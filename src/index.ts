import configYaml from "../config.yaml?raw";
import { ConfigError, parseConfig, type RouterConfig } from "./config";
import { apiError, handleChatCompletions, type FetchLike, type RouterEnv } from "./router";

export interface WorkerApp {
	fetch(request: Request, env: RouterEnv): Promise<Response>;
}

/**
 * 用一段 YAML 创建 Worker 应用。fetchImpl 可在测试中替换成 mock。
 * 配置在第一次请求时解析并缓存，修改 config.yaml 后需要重启或重新部署。
 */
export function createWorker(configYamlSource: string, fetchImpl?: FetchLike): WorkerApp {
	let config: RouterConfig | undefined;
	let configError: string | undefined;

	function loadConfig(): RouterConfig {
		if (config) {
			return config;
		}
		if (configError !== undefined) {
			throw new ConfigError(configError);
		}

		try {
			config = parseConfig(configYamlSource);
			return config;
		} catch (error) {
			configError = error instanceof Error ? error.message : String(error);
			throw error instanceof ConfigError ? error : new ConfigError(configError);
		}
	}

	return {
		async fetch(request, env) {
			let loadedConfig: RouterConfig;
			try {
				loadedConfig = loadConfig();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return apiError({
					status: 500,
					message: `Invalid config.yaml: ${message}`,
					type: "server_error",
					code: "configuration_error",
				});
			}

			try {
				const upstreamFetch: FetchLike = fetchImpl ?? ((input, init) => fetch(input, init));
				return await handleChatCompletions(request, env, loadedConfig, upstreamFetch);
			} catch (error) {
				console.error("Unhandled error while handling a chat completions request", error);
				return apiError({
					status: 500,
					message: "Internal server error.",
					type: "server_error",
					code: "internal_error",
				});
			}
		},
	};
}

const worker = createWorker(configYaml);

export default {
	async fetch(request, env, _ctx): Promise<Response> {
		return worker.fetch(request, env as unknown as RouterEnv);
	},
} satisfies ExportedHandler<Env>;
