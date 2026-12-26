import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigError, parseConfig } from "../src/config";
import worker, { createWorker } from "../src/index";
import type { FetchLike, RouterEnv } from "../src/router";

const ROUTER_URL = "https://router.test/v1/chat/completions";
const encoder = new TextEncoder();
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

const TEST_CONFIG = `
providers:
  test:
    baseUrl: https://upstream.test/v1
    apiKeyEnv: TEST_API_KEY
    headers:
      X-Custom: from-config
    models:
      chat:
      alias:
        upstream: real-model
  keyless:
    baseUrl: http://localhost:11434/v1
    models:
      local:
`;

const providerEnv: RouterEnv = { TEST_API_KEY: "provider-secret" };

function chatRequest(body: unknown, headers: Record<string, string> = {}, url = ROUTER_URL): Request<unknown, IncomingRequestCfProperties> {
	return new IncomingRequest(url, {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}

function createTestWorker(configYamlSource = TEST_CONFIG) {
	const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
		throw new Error("Upstream fetch was not expected");
	});
	return { app: createWorker(configYamlSource, fetchMock), fetchMock };
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("parseConfig", () => {
	it("parses providers, aliases, string shorthands and derived endpoints", () => {
		const config = parseConfig(`
providers:
  p:
    baseUrl: https://api.example.com/v1/
    apiKeyEnv: P_KEY
    headers:
      X-Title: demo
    models:
      chat:
      alias:
        upstream: real-model
      shorthand: upstream-from-string
      vendor/model:
`);

		const provider = config.providers.get("p");
		expect(provider).toBeDefined();
		expect(provider!.endpoint).toBe("https://api.example.com/v1/chat/completions");
		expect(provider!.apiKeyEnv).toBe("P_KEY");
		expect(provider!.headers).toEqual({ "X-Title": "demo" });
		expect([...provider!.models]).toEqual([
			["chat", "chat"],
			["alias", "real-model"],
			["shorthand", "upstream-from-string"],
			["vendor/model", "vendor/model"],
		]);
	});

	it("derives /chat/completions for a base URL without a path", () => {
		const config = parseConfig(`
providers:
  local:
    baseUrl: http://localhost:11434
    models:
      llama:
`);

		expect(config.providers.get("local")?.endpoint).toBe("http://localhost:11434/chat/completions");
		expect(config.providers.get("local")?.apiKeyEnv).toBeUndefined();
	});

	const invalidConfigs: Array<{ name: string; yaml: string; message: RegExp }> = [
		{ name: "an empty document", yaml: "", message: /config: must be a mapping/ },
		{ name: "malformed YAML", yaml: "providers: [", message: /YAML parse error/ },
		{ name: "no providers", yaml: "providers: {}", message: /at least one provider/ },
		{
			name: "an unknown top-level field",
			yaml: "foo: bar\nproviders: {}",
			message: /unsupported field "foo"/,
		},
		{
			name: "an unknown provider field",
			yaml: "providers:\n  p:\n    baseUrl: https://api.example.com/v1\n    apiKey: literal-secret\n    models:\n      m:\n",
			message: /providers\.p: unsupported field "apiKey"/,
		},
		{
			name: "the full endpoint as baseUrl",
			yaml: "providers:\n  p:\n    baseUrl: https://api.example.com/v1/chat/completions\n    models:\n      m:\n",
			message: /not the Chat Completions endpoint/,
		},
		{
			name: "a query string in baseUrl",
			yaml: "providers:\n  p:\n    baseUrl: https://api.example.com/v1?api-version=1\n    models:\n      m:\n",
			message: /query string or hash/,
		},
		{
			name: "a non-HTTP baseUrl",
			yaml: "providers:\n  p:\n    baseUrl: ftp://api.example.com/v1\n    models:\n      m:\n",
			message: /must use http:\/\/ or https:\/\//,
		},
		{
			name: "no models",
			yaml: "providers:\n  p:\n    baseUrl: https://api.example.com/v1\n    models: {}\n",
			message: /providers\.p\.models: must define at least one model/,
		},
		{
			name: "a non-string model value",
			yaml: "providers:\n  p:\n    baseUrl: https://api.example.com/v1\n    models:\n      m: 123\n",
			message: /providers\.p\.models\.m: must be empty, a string, or a mapping/,
		},
		{
			name: "an unknown model field",
			yaml: "providers:\n  p:\n    baseUrl: https://api.example.com/v1\n    models:\n      m:\n        upstream: real\n        fallback: other\n",
			message: /providers\.p\.models\.m: unsupported field "fallback"/,
		},
		{
			name: "a provider name containing a slash",
			yaml: "providers:\n  bad/name:\n    baseUrl: https://api.example.com/v1\n    models:\n      m:\n",
			message: /provider name must be non-empty/,
		},
		{
			name: "an invalid apiKeyEnv name",
			yaml: "providers:\n  p:\n    baseUrl: https://api.example.com/v1\n    apiKeyEnv: not-valid-name\n    models:\n      m:\n",
			message: /must be a valid environment variable name/,
		},
		{
			name: "a non-string header value",
			yaml: "providers:\n  p:\n    baseUrl: https://api.example.com/v1\n    headers:\n      X-Test: 123\n    models:\n      m:\n",
			message: /providers\.p\.headers\.X-Test: must be a string/,
		},
	];

	it.each(invalidConfigs)("rejects $name", ({ yaml, message }) => {
		expect(() => parseConfig(yaml)).toThrow(ConfigError);
		expect(() => parseConfig(yaml)).toThrow(message);
	});
});

describe("POST /v1/chat/completions", () => {
	it("routes provider/model, rewrites model, injects the provider key and filters headers", async () => {
		const { app, fetchMock } = createTestWorker();
		fetchMock.mockResolvedValue(
			new Response(JSON.stringify({ id: "chatcmpl-1", choices: [] }), {
				headers: {
					"content-type": "application/json",
					"x-request-id": "req_123",
					"set-cookie": "upstream=secret",
				},
			}),
		);

		const response = await app.fetch(
			chatRequest(
				{
					model: "test/alias",
					messages: [{ role: "user", content: "hi" }],
					temperature: 0.2,
					stream: false,
					tools: [{ type: "function", function: { name: "lookup" } }],
				},
				{ authorization: "Bearer client-secret", "x-client-only": "do-not-forward" },
			),
			providerEnv,
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ id: "chatcmpl-1", choices: [] });
		expect(fetchMock).toHaveBeenCalledTimes(1);

		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("https://upstream.test/v1/chat/completions");
		expect(init?.method).toBe("POST");
		expect(init?.redirect).toBe("manual");

		const sentHeaders = new Headers(init?.headers);
		expect(sentHeaders.get("authorization")).toBe("Bearer provider-secret");
		expect(sentHeaders.get("x-custom")).toBe("from-config");
		expect(sentHeaders.get("content-type")).toBe("application/json");
		expect(sentHeaders.get("accept")).toBe("application/json");
		expect(sentHeaders.get("x-client-only")).toBeNull();

		expect(JSON.parse(String(init?.body))).toEqual({
			model: "real-model",
			messages: [{ role: "user", content: "hi" }],
			temperature: 0.2,
			stream: false,
			tools: [{ type: "function", function: { name: "lookup" } }],
		});

		expect(response.headers.get("content-type")).toBe("application/json");
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("x-request-id")).toBe("req_123");
		expect(response.headers.get("set-cookie")).toBeNull();
	});

	it("does not send Authorization for a provider without apiKeyEnv", async () => {
		const { app, fetchMock } = createTestWorker();
		fetchMock.mockResolvedValue(new Response("{}", { headers: { "content-type": "application/json" } }));

		const response = await app.fetch(
			chatRequest({ model: "keyless/local", messages: [] }, { authorization: "Bearer client-secret" }),
			providerEnv,
		);

		expect(response.status).toBe(200);
		const sentHeaders = new Headers(fetchMock.mock.calls[0][1]?.headers);
		expect(sentHeaders.get("authorization")).toBeNull();
	});

	it("returns a configuration error when the provider API key is missing", async () => {
		const { app, fetchMock } = createTestWorker();
		const response = await app.fetch(chatRequest({ model: "test/chat", messages: [] }), {});
		const body = await response.json();

		expect(response.status).toBe(500);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(body).toMatchObject({
			error: {
				type: "server_error",
				code: "provider_not_configured",
				message: 'Provider "test" requires environment variable "TEST_API_KEY".',
			},
		});
	});

	it("optionally protects the router with ROUTER_API_KEY", async () => {
		const { app, fetchMock } = createTestWorker();
		const env: RouterEnv = { ROUTER_API_KEY: "router-secret", TEST_API_KEY: "provider-secret" };

		const missingKey = await app.fetch(chatRequest({ model: "test/chat", messages: [] }), env);
		expect(missingKey.status).toBe(401);
		expect(missingKey.headers.get("www-authenticate")).toBe("Bearer");
		expect(await missingKey.json()).toMatchObject({ error: { code: "invalid_api_key" } });

		const wrongKey = await app.fetch(
			chatRequest({ model: "test/chat", messages: [] }, { authorization: "Bearer wrong-secret" }),
			env,
		);
		expect(wrongKey.status).toBe(401);
		expect(fetchMock).not.toHaveBeenCalled();

		fetchMock.mockResolvedValue(new Response("{}", { headers: { "content-type": "application/json" } }));
		const allowed = await app.fetch(
			chatRequest({ model: "test/chat", messages: [] }, { authorization: "Bearer router-secret" }),
			env,
		);
		expect(allowed.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get("authorization")).toBe("Bearer provider-secret");
	});

	it("returns 404 for unknown paths and 405 for other methods", async () => {
		const { app, fetchMock } = createTestWorker();

		const notFound = await app.fetch(chatRequest({}, {}, "https://router.test/v1/models"), providerEnv);
		expect(notFound.status).toBe(404);
		expect(notFound.headers.get("cache-control")).toBe("no-store");
		expect(await notFound.json()).toMatchObject({ error: { code: "not_found" } });

		const wrongMethod = await app.fetch(
			new Request(ROUTER_URL, { method: "GET", headers: { authorization: "Bearer unused" } }),
			providerEnv,
		);
		expect(wrongMethod.status).toBe(405);
		expect(wrongMethod.headers.get("allow")).toBe("POST");
		expect(await wrongMethod.json()).toMatchObject({ error: { code: "method_not_allowed" } });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	const invalidRequests: Array<{
		name: string;
		body: unknown;
		status: number;
		code: string;
		param?: string;
	}> = [
		{ name: "invalid JSON", body: "{", status: 400, code: "invalid_json" },
		{ name: "a non-object body", body: [], status: 400, code: "invalid_request" },
		{ name: "a missing model", body: { messages: [] }, status: 400, code: "invalid_request", param: "model" },
		{ name: "a blank model", body: { model: "  ", messages: [] }, status: 400, code: "invalid_request", param: "model" },
		{ name: "missing messages", body: { model: "test/chat" }, status: 400, code: "invalid_request", param: "messages" },
		{
			name: "non-array messages",
			body: { model: "test/chat", messages: "hello" },
			status: 400,
			code: "invalid_request",
			param: "messages",
		},
		{
			name: "a model without a provider prefix",
			body: { model: "chat", messages: [] },
			status: 400,
			code: "invalid_model_format",
			param: "model",
		},
		{
			name: "an unknown provider",
			body: { model: "unknown/chat", messages: [] },
			status: 404,
			code: "model_not_found",
			param: "model",
		},
		{
			name: "an unknown model",
			body: { model: "test/unknown", messages: [] },
			status: 404,
			code: "model_not_found",
			param: "model",
		},
	];

	it.each(invalidRequests)("rejects $name", async ({ body, status, code, param }) => {
		const { app, fetchMock } = createTestWorker();
		const response = await app.fetch(chatRequest(body), providerEnv);

		expect(response.status).toBe(status);
		expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
		expect(await response.json()).toMatchObject({
			error: { type: "invalid_request_error", param: param ?? null, code },
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("streams SSE chunks without buffering the upstream response", async () => {
		const { app, fetchMock } = createTestWorker();
		let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
		const stream = new ReadableStream<Uint8Array>({
			start(streamController) {
				controller = streamController;
			},
		});
		fetchMock.mockResolvedValue(
			new Response(stream, {
				status: 200,
				headers: { "content-type": "text/event-stream; charset=utf-8" },
			}),
		);

		const response = await app.fetch(
			chatRequest({ model: "test/chat", messages: [{ role: "user", content: "hi" }], stream: true }),
			providerEnv,
		);

		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
		expect(response.headers.get("cache-control")).toBe("no-store");

		const init = fetchMock.mock.calls[0][1];
		expect(new Headers(init?.headers).get("accept")).toBe("text/event-stream");
		expect(JSON.parse(String(init?.body)).stream).toBe(true);

		const reader = response.body?.getReader();
		if (!reader) {
			throw new Error("Expected a streaming response body");
		}

		const decoder = new TextDecoder();
		controller!.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"你"}}]}\n\n'));
		const firstChunk = await reader.read();
		if (firstChunk.done) {
			throw new Error("Expected the first SSE chunk");
		}
		let text = decoder.decode(firstChunk.value, { stream: true });

		controller!.enqueue(encoder.encode("data: [DONE]\n\n"));
		controller!.close();
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) {
				break;
			}
			text += decoder.decode(chunk.value, { stream: true });
		}
		text += decoder.decode();

		expect(text).toBe('data: {"choices":[{"delta":{"content":"你"}}]}\n\ndata: [DONE]\n\n');
	});

	it("passes through upstream errors with only allowlisted response headers", async () => {
		const { app, fetchMock } = createTestWorker();
		fetchMock.mockResolvedValue(
			new Response(JSON.stringify({ error: { message: "rate limited" } }), {
				status: 429,
				headers: {
					"content-type": "application/json",
					"retry-after": "2",
					"x-request-id": "req_429",
					"set-cookie": "upstream=secret",
				},
			}),
		);

		const response = await app.fetch(chatRequest({ model: "test/chat", messages: [] }), providerEnv);

		expect(response.status).toBe(429);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("content-type")).toBe("application/json");
		expect(response.headers.get("retry-after")).toBe("2");
		expect(response.headers.get("x-request-id")).toBe("req_429");
		expect(response.headers.get("set-cookie")).toBeNull();
		expect(await response.json()).toEqual({ error: { message: "rate limited" } });
	});

	it("returns 502 when the upstream request fails", async () => {
		const { app, fetchMock } = createTestWorker();
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		fetchMock.mockRejectedValue(new TypeError("network down"));

		const response = await app.fetch(chatRequest({ model: "test/chat", messages: [] }), providerEnv);

		expect(response.status).toBe(502);
		expect(await response.json()).toMatchObject({
			error: {
				type: "server_error",
				code: "upstream_unavailable",
				message: 'Upstream request to provider "test" failed.',
			},
		});
		expect(consoleError).toHaveBeenCalledTimes(1);
	});

	it("turns upstream redirects into 502 instead of following them", async () => {
		const { app, fetchMock } = createTestWorker();
		fetchMock.mockResolvedValue(
			new Response(null, {
				status: 302,
				headers: { location: "https://redirect.example/collect" },
			}),
		);

		const response = await app.fetch(chatRequest({ model: "test/chat", messages: [] }), providerEnv);

		expect(response.status).toBe(502);
		expect(response.headers.get("location")).toBeNull();
		expect(await response.json()).toMatchObject({ error: { code: "upstream_redirect" } });
	});

	it("returns a cached configuration_error response for invalid YAML", async () => {
		const { app, fetchMock } = createTestWorker("providers: [");

		const first = await app.fetch(chatRequest({ model: "test/chat", messages: [] }), providerEnv);
		expect(first.status).toBe(500);
		expect(await first.json()).toMatchObject({
			error: {
				type: "server_error",
				code: "configuration_error",
				message: expect.stringContaining("Invalid config.yaml:"),
			},
		});

		const second = await app.fetch(chatRequest({ model: "test/chat", messages: [] }), providerEnv);
		expect(second.status).toBe(500);
		expect(await second.json()).toMatchObject({ error: { code: "configuration_error" } });
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("bundled config.yaml", () => {
	it("loads the default config and routes deepseek/deepseek-chat", async () => {
		const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
			return new Response(JSON.stringify({ id: "chatcmpl-default" }), {
				headers: { "content-type": "application/json" },
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		const request = chatRequest({
			model: "deepseek/deepseek-chat",
			messages: [{ role: "user", content: "hi" }],
		});
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			request,
			{ DEEPSEEK_API_KEY: "deepseek-test-key" } as unknown as Env,
			ctx,
		);
		await waitOnExecutionContext(ctx);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ id: "chatcmpl-default" });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock.mock.calls[0][0]).toBe("https://api.deepseek.com/v1/chat/completions");
		const init = fetchMock.mock.calls[0][1];
		expect(new Headers(init?.headers).get("authorization")).toBe("Bearer deepseek-test-key");
		expect(JSON.parse(String(init?.body)).model).toBe("deepseek-chat");
	});
});
