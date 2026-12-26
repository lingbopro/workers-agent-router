import type { RouterConfig } from "./config";

export type RouterEnv = Readonly<Record<string, string | undefined>>;

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface ApiErrorOptions {
	status: number;
	message: string;
	type?: string;
	param?: string | null;
	code?: string | null;
	headers?: HeadersInit;
}

/** 生成 OpenAI 风格的错误响应。 */
export function apiError({
	status,
	message,
	type = "invalid_request_error",
	param = null,
	code = null,
	headers,
}: ApiErrorOptions): Response {
	const responseHeaders = new Headers(headers);
	responseHeaders.set("content-type", "application/json; charset=utf-8");
	responseHeaders.set("cache-control", "no-store");

	return new Response(JSON.stringify({ error: { message, type, param, code } }), {
		status,
		headers: responseHeaders,
	});
}

function isMapping(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAuthorized(request: Request, env: RouterEnv): boolean {
	const expected = env.ROUTER_API_KEY;
	if (!expected) {
		return true;
	}

	const authorization = request.headers.get("authorization");
	if (!authorization) {
		return false;
	}
	const match = /^Bearer[ \t]+(.+)$/i.exec(authorization);
	return match?.[1] === expected;
}

function splitModelName(model: string): { providerName: string; modelName: string } | null {
	const separator = model.indexOf("/");
	if (separator <= 0 || separator === model.length - 1) {
		return null;
	}
	return {
		providerName: model.slice(0, separator),
		modelName: model.slice(separator + 1),
	};
}

const UPSTREAM_RESPONSE_HEADERS = ["content-type", "x-request-id", "request-id", "retry-after"] as const;

function proxyUpstreamResponse(upstream: Response): Response {
	const headers = new Headers();
	for (const name of UPSTREAM_RESPONSE_HEADERS) {
		const value = upstream.headers.get(name);
		if (value !== null) {
			headers.set(name, value);
		}
	}
	headers.set("cache-control", "no-store");

	// 直接转发上游的 ReadableStream，SSE 数据会逐块到达客户端，不在 Worker 内缓冲。
	const hasBody = upstream.body !== null && upstream.status !== 204 && upstream.status !== 304;
	return new Response(hasBody ? upstream.body : null, {
		status: upstream.status,
		headers,
	});
}

/**
 * 处理 POST /v1/chat/completions。
 * 请求体只改写 model 字段，其余字段原样交给上游。
 */
export async function handleChatCompletions(
	request: Request,
	env: RouterEnv,
	config: RouterConfig,
	fetchImpl: FetchLike,
): Promise<Response> {
	const { pathname } = new URL(request.url);
	if (pathname !== "/v1/chat/completions") {
		return apiError({ status: 404, message: "Not found.", code: "not_found" });
	}
	if (request.method !== "POST") {
		return apiError({
			status: 405,
			message: 'Method not allowed. Use "POST /v1/chat/completions".',
			code: "method_not_allowed",
			headers: { allow: "POST" },
		});
	}
	if (!isAuthorized(request, env)) {
		return apiError({
			status: 401,
			message: "Invalid or missing router API key.",
			code: "invalid_api_key",
			headers: { "www-authenticate": "Bearer" },
		});
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return apiError({
			status: 400,
			message: "Request body must be valid JSON.",
			code: "invalid_json",
		});
	}
	if (!isMapping(body)) {
		return apiError({
			status: 400,
			message: "Request body must be a JSON object.",
			code: "invalid_request",
		});
	}

	const requestedModel = body.model;
	if (typeof requestedModel !== "string" || requestedModel.trim() === "") {
		return apiError({
			status: 400,
			message: 'Field "model" must be a non-empty string.',
			param: "model",
			code: "invalid_request",
		});
	}
	if (!Array.isArray(body.messages)) {
		return apiError({
			status: 400,
			message: 'Field "messages" must be an array.',
			param: "messages",
			code: "invalid_request",
		});
	}

	const modelParts = splitModelName(requestedModel);
	if (!modelParts) {
		return apiError({
			status: 400,
			message: 'The "model" field must use the form "provider/model".',
			param: "model",
			code: "invalid_model_format",
		});
	}

	const provider = config.providers.get(modelParts.providerName);
	if (!provider) {
		return apiError({
			status: 404,
			message: `Provider "${modelParts.providerName}" is not configured.`,
			param: "model",
			code: "model_not_found",
		});
	}

	const upstreamModel = provider.models.get(modelParts.modelName);
	if (upstreamModel === undefined) {
		return apiError({
			status: 404,
			message: `Model "${requestedModel}" is not configured.`,
			param: "model",
			code: "model_not_found",
		});
	}

	let apiKey: string | undefined;
	if (provider.apiKeyEnv) {
		apiKey = env[provider.apiKeyEnv];
		if (!apiKey) {
			return apiError({
				status: 500,
				message: `Provider "${modelParts.providerName}" requires environment variable "${provider.apiKeyEnv}".`,
				type: "server_error",
				code: "provider_not_configured",
			});
		}
	}

	const headers = new Headers({ ...provider.headers });
	headers.set("content-type", "application/json");
	headers.set("accept", body.stream === true ? "text/event-stream" : "application/json");
	if (apiKey) {
		headers.set("authorization", `Bearer ${apiKey}`);
	}

	let upstreamResponse: Response;
	try {
		upstreamResponse = await fetchImpl(provider.endpoint, {
			method: "POST",
			headers,
			body: JSON.stringify({ ...body, model: upstreamModel }),
			// 不自动跟随重定向，避免把 Authorization 带到另一个地址。重定向会在下面转成 502。
			redirect: "manual",
			signal: request.signal,
		});
	} catch (error) {
		console.error(`Upstream request failed for provider "${modelParts.providerName}"`, error);
		return apiError({
			status: 502,
			message: `Upstream request to provider "${modelParts.providerName}" failed.`,
			type: "server_error",
			code: "upstream_unavailable",
		});
	}

	if (upstreamResponse.status >= 300 && upstreamResponse.status < 400) {
		void upstreamResponse.body?.cancel().catch(() => {});
		return apiError({
			status: 502,
			message: `Provider "${modelParts.providerName}" returned an unexpected redirect (HTTP ${upstreamResponse.status}).`,
			type: "server_error",
			code: "upstream_redirect",
		});
	}

	return proxyUpstreamResponse(upstreamResponse);
}
