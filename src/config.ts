import { parse } from "yaml";

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
	}
}

export interface ProviderConfig {
	/** 上游 Chat Completions 的完整地址。 */
	readonly endpoint: string;
	/** 保存 API Key 的环境变量名；未配置时不发送 Authorization。 */
	readonly apiKeyEnv?: string;
	/** 请求上游时额外附加的固定请求头。 */
	readonly headers: Readonly<Record<string, string>>;
	/** 对外模型名 -> 上游模型名。 */
	readonly models: ReadonlyMap<string, string>;
}

export interface RouterConfig {
	readonly providers: ReadonlyMap<string, ProviderConfig>;
}

const ROOT_FIELDS = new Set(["providers"]);
const PROVIDER_FIELDS = new Set(["baseUrl", "apiKeyEnv", "headers", "models"]);
const MODEL_FIELDS = new Set(["upstream"]);

function fail(path: string, message: string): never {
	throw new ConfigError(path ? `${path}: ${message}` : message);
}

function isMapping(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectMapping(value: unknown, path: string): Record<string, unknown> {
	if (!isMapping(value)) {
		fail(path, "must be a mapping");
	}
	return value;
}

function expectString(value: unknown, path: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		fail(path, "must be a non-empty string");
	}
	return value;
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: Set<string>, path: string): void {
	for (const key of Object.keys(value)) {
		if (!allowed.has(key)) {
			fail(path, `unsupported field "${key}"`);
		}
	}
}

function parseChatCompletionsUrl(value: unknown, path: string): string {
	const raw = expectString(value, path);
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return fail(path, "must be a valid http(s) URL");
	}

	if (url.protocol !== "http:" && url.protocol !== "https:") {
		fail(path, "must use http:// or https://");
	}
	if (url.username !== "" || url.password !== "") {
		fail(path, "must not include credentials");
	}
	if (url.search !== "" || url.hash !== "") {
		fail(path, "must not include a query string or hash");
	}

	const basePath = url.pathname.replace(/\/+$/, "");
	if (basePath.endsWith("/chat/completions")) {
		fail(path, 'must be the API base URL (for example "https://api.example.com/v1"), not the Chat Completions endpoint');
	}

	url.pathname = `${basePath}/chat/completions`;
	return url.toString();
}

function parseHeaders(value: unknown, path: string): Readonly<Record<string, string>> {
	if (value === undefined) {
		return {};
	}
	const raw = expectMapping(value, path);
	const headers: Record<string, string> = {};
	for (const [name, headerValue] of Object.entries(raw)) {
		if (typeof headerValue !== "string") {
			fail(`${path}.${name}`, "must be a string");
		}
		headers[name] = headerValue;
	}
	try {
		new Headers(headers);
	} catch {
		fail(path, "contains an invalid HTTP header");
	}
	return headers;
}

function parseModelName(name: string, path: string): void {
	if (name.trim() === "" || name.trim() !== name) {
		fail(path, `model name ${JSON.stringify(name)} must be non-empty and have no surrounding whitespace`);
	}
}

function parseUpstreamModel(value: unknown, path: string, exposedName: string): string {
	if (value === null || value === undefined) {
		return exposedName;
	}
	if (typeof value === "string") {
		return expectString(value, path);
	}
	if (!isMapping(value)) {
		fail(path, 'must be empty, a string, or a mapping with an "upstream" field');
	}

	rejectUnknownFields(value, MODEL_FIELDS, path);
	if (value.upstream === undefined) {
		return exposedName;
	}
	return expectString(value.upstream, `${path}.upstream`);
}

function parseProvider(name: string, value: unknown): ProviderConfig {
	const path = `providers.${name}`;
	const raw = expectMapping(value, path);
	rejectUnknownFields(raw, PROVIDER_FIELDS, path);

	const endpoint = parseChatCompletionsUrl(raw.baseUrl, `${path}.baseUrl`);

	let apiKeyEnv: string | undefined;
	if (raw.apiKeyEnv !== undefined) {
		apiKeyEnv = expectString(raw.apiKeyEnv, `${path}.apiKeyEnv`);
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
			fail(`${path}.apiKeyEnv`, "must be a valid environment variable name");
		}
	}

	const headers = parseHeaders(raw.headers, `${path}.headers`);
	const rawModels = expectMapping(raw.models, `${path}.models`);
	const modelEntries = Object.entries(rawModels);
	if (modelEntries.length === 0) {
		fail(`${path}.models`, "must define at least one model");
	}

	const models = new Map<string, string>();
	for (const [modelName, modelValue] of modelEntries) {
		const modelPath = `${path}.models.${modelName}`;
		parseModelName(modelName, modelPath);
		models.set(modelName, parseUpstreamModel(modelValue, modelPath, modelName));
	}

	return { endpoint, apiKeyEnv, headers, models };
}

/**
 * 解析并校验 config.yaml。API Key 不存放在配置中，只在请求时按 apiKeyEnv 从环境读取。
 */
export function parseConfig(source: string): RouterConfig {
	let parsed: unknown;
	try {
		parsed = parse(source);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new ConfigError(`YAML parse error: ${detail}`);
	}

	const raw = expectMapping(parsed, "config");
	rejectUnknownFields(raw, ROOT_FIELDS, "config");

	const rawProviders = expectMapping(raw.providers, "providers");
	const providerEntries = Object.entries(rawProviders);
	if (providerEntries.length === 0) {
		fail("providers", "must define at least one provider");
	}

	const providers = new Map<string, ProviderConfig>();
	for (const [name, providerValue] of providerEntries) {
		if (name.trim() === "" || name.trim() !== name || name.includes("/")) {
			fail(`providers.${name}`, 'provider name must be non-empty, contain no "/", and have no surrounding whitespace');
		}
		providers.set(name, parseProvider(name, providerValue));
	}

	return { providers };
}
