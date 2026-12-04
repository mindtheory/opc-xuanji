/**
 * Super Agent 桥（OPC-SDD-003 §4）：opc-xuanji 依赖 dsh-super-agents 的唯一跨层出口。
 *
 * 契约纪律：
 * - 只走回环 HTTP（/api/dsh-super-agents/*），无进程内直调（依赖方向单向）；
 * - 凭据：DSH 0.2.3 起 web 路由默认 required，匿名回环调用会收到 401 "unauthorized"。
 *   桥在收到 401 时自动用启动令牌（launch-token 文件，systemd ExecStartPost 每次重启刷新）
 *   走根路由 token 交换换 dsh-auth-* 会话 Cookie，缓存后重试一次；令牌文件缺失时如实报错。
 * - 每请求超时（默认 8s），连接失败/非 2xx 统一抛 OpcError(ERR.AGENT_UNAVAILABLE)，
 *   调用方（工具层）转成对用户可读的降级文案，绝不拖垮中枢其余功能；
 * - upsertAgent 以 agent 名为键幂等（先 list 后 create/update）；
 * - fetchImpl 可注入，单元测试用本地桩服务器验证请求形状与错误映射。
 */
import { readFileSync } from "node:fs";
import { OpcError, ERR } from "../platform/errors.ts";

export interface BridgeAgentRow {
  id: string;
  name: string;
  systemRole?: string;
  model?: string;
  cwd?: string;
  learn?: boolean;
  enabled?: boolean;
}

export interface BridgeHealth {
  ok: boolean;
  paused: boolean;
  problems: { name: string; level: string; note: string }[];
  health: { name: string; level: string; note: string }[];
  queue: number;
  active: number;
}

export interface BridgeRunRow {
  id: string;
  agentId: string;
  kind: string;
  status: string;
  createdAt: string;
  endedAt?: string;
  error?: string;
  resultHead?: string;
}

export interface BridgeRunDetail {
  run: BridgeRunRow;
  artifact: string;
  logTail: string;
}

export interface BridgeOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** 启动令牌文件路径；缺省取 env OPC_DSH_LAUNCH_TOKEN_FILE，再缺省取本机 dsh 部署约定路径。 */
  tokenFile?: string;
}

const DEFAULT_BASE = "http://127.0.0.1:3081";
const UNAVAILABLE_HINT = "dsh-super-agents 不可达：确认它已安装并在同一 web profile 启用（默认回环 3081）";
const DEFAULT_TOKEN_FILE = "/home/canetwork/dsh/launch-token";

export class SuperAgentsBridge {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly tokenFile: string;
  /** 交换来的会话 Cookie（形如 "dsh-auth-xxx=v1...."）；空串表示尚未取得。 */
  private authCookie = "";
  /** 并发请求共享同一次令牌交换，避免 401 惊群。 */
  private authPending: Promise<string> | null = null;

  constructor(options: BridgeOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.tokenFile = options.tokenFile ?? (process.env.OPC_DSH_LAUNCH_TOKEN_FILE?.trim() || DEFAULT_TOKEN_FILE);
  }

  /** 健康板；不可达时返回 reachable:false（供 /health 聚合，不抛错）。短超时，避免拖慢健康检查。 */
  async healthSafe(shortTimeoutMs = 2_000): Promise<{ reachable: boolean; paused?: boolean; problems?: BridgeHealth["problems"]; queue?: number; active?: number; error?: string }> {
    try {
      const h = await this.request<BridgeHealth>("/api/dsh-super-agents/health", { timeoutMs: shortTimeoutMs });
      return { reachable: true, paused: h.paused, problems: h.problems, queue: h.queue, active: h.active };
    } catch (error) {
      return { reachable: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 底层请求：超时 + 错误码归一。非 2xx / 网络失败一律 ERR-AGENT-001；401 时换 Cookie 重试一次。 */
  private async request<T>(path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
    const first = await this.attempt(path, init, this.authCookie);
    if (first.status !== 401) return this.parse<T>(path, first);
    const cookie = await this.refreshAuth();
    if (cookie === "") {
      throw new OpcError(
        ERR.AGENT_UNAVAILABLE,
        `dsh-super-agents ${path} 被拒绝（401）：缺少会话凭据，且启动令牌交换失败（检查令牌文件 ${this.tokenFile} 是否存在且非空）`,
        502,
      );
    }
    const second = await this.attempt(path, init, cookie);
    if (second.status === 401) {
      throw new OpcError(
        ERR.AGENT_UNAVAILABLE,
        `dsh-super-agents ${path} 被拒绝（401）：令牌交换成功但会话仍被拒，确认 dsh 主机与令牌文件（${this.tokenFile}）属于同一实例`,
        502,
      );
    }
    return this.parse<T>(path, second);
  }

  /** 单次 HTTP 尝试：只负责发出去、拿回状态与文本；错误映射交给 parse。 */
  private async attempt(
    path: string,
    init: { method?: string; body?: unknown; timeoutMs?: number },
    cookie: string,
  ): Promise<{ status: number; ok: boolean; text: string }> {
    const controller = new AbortController();
    const timeout = init.timeoutMs ?? this.timeoutMs;
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const headers: Record<string, string> = {};
      if (init.body !== undefined) headers["content-type"] = "application/json";
      if (cookie !== "") headers["cookie"] = cookie;
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: init.method ?? "GET",
        signal: controller.signal,
        headers,
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      const text = await response.text();
      return { status: response.status, ok: response.ok, text };
    } catch (error) {
      if (error instanceof OpcError) throw error;
      const reason = error instanceof Error && error.name === "AbortError" ? `超时 ${timeout}ms` : String((error as Error)?.message ?? error);
      throw new OpcError(ERR.AGENT_UNAVAILABLE, `${UNAVAILABLE_HINT}（${reason}）`, 502);
    } finally {
      clearTimeout(timer);
    }
  }

  /** 响应体解析与错误码归一（与原实现一致：非 JSON / 非 2xx 均 ERR-AGENT-001）。 */
  private parse<T>(path: string, res: { status: number; ok: boolean; text: string }): T {
    let data: unknown = {};
    try {
      data = res.text ? JSON.parse(res.text) : {};
    } catch {
      throw new OpcError(ERR.AGENT_UNAVAILABLE, `dsh-super-agents 响应非 JSON（${path}，HTTP ${res.status}）`, 502);
    }
    if (!res.ok) {
      const detail = (data as { error?: string }).error ?? `HTTP ${res.status}`;
      throw new OpcError(ERR.AGENT_UNAVAILABLE, `dsh-super-agents ${path} 失败：${detail}`, 502);
    }
    return data as T;
  }

  /** 用启动令牌换会话 Cookie；并发共享一次交换，成功后缓存（主机重启换签名密钥后旧 Cookie 失效，再走 401 重换）。 */
  private refreshAuth(): Promise<string> {
    if (this.authPending === null) {
      this.authPending = this.exchangeCookie()
        .then((cookie) => {
          this.authCookie = cookie;
          return cookie;
        })
        .finally(() => {
          this.authPending = null;
        });
    }
    return this.authPending;
  }

  /** 根路由 token 交换（DSH token 插件）：GET /?token=<launch-token> → 303 + Set-Cookie: dsh-auth-*。 */
  private async exchangeCookie(): Promise<string> {
    let token = "";
    try {
      token = readFileSync(this.tokenFile, "utf8").trim();
    } catch {
      return "";
    }
    if (token === "") return "";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/?token=${encodeURIComponent(token)}`, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
      });
      if (res.status < 300 || res.status >= 400) return "";
      const getter = (res.headers as { getSetCookie?: () => string[] }).getSetCookie;
      const lines: string[] = typeof getter === "function"
        ? getter.call(res.headers)
        : [res.headers.get("set-cookie") ?? ""];
      for (const line of lines) {
        const pair = String(line ?? "").split(";")[0]?.trim() ?? "";
        if (pair.split("=")[0]?.startsWith("dsh-auth-") === true) return pair;
      }
      return "";
    } catch {
      return "";
    } finally {
      clearTimeout(timer);
    }
  }

  async health(): Promise<BridgeHealth> {
    return this.request<BridgeHealth>("/api/dsh-super-agents/health");
  }

  async listAgents(): Promise<BridgeAgentRow[]> {
    const data = await this.request<{ agents: BridgeAgentRow[] }>("/api/dsh-super-agents/state");
    return data.agents ?? [];
  }

  /** 运行记录（按 agentId 过滤可选；只读）。 */
  async runs(agentId?: string): Promise<BridgeRunRow[]> {
    const data = await this.request<{ runs?: BridgeRunRow[] }>("/api/dsh-super-agents/state");
    const runs = data.runs ?? [];
    return agentId === undefined ? runs : runs.filter((r) => r.agentId === agentId);
  }

  /** 以 name 为键幂等 upsert：存在则 update，否则 create。 */
  async upsertAgent(input: { name: string; systemRole: string; model?: string; cwd?: string; learn?: boolean }): Promise<BridgeAgentRow> {
    const existing = (await this.listAgents()).find((a) => a.name === input.name);
    const body = existing
      ? { id: existing.id, ...input }
      : input;
    const data = await this.request<{ ok: boolean; agent: BridgeAgentRow }>("/api/dsh-super-agents/agent-save", {
      method: "POST",
      body,
    });
    return data.agent;
  }

  async dispatch(agentId: string, prompt: string): Promise<{ runId: string }> {
    return this.request<{ ok: boolean; runId: string }>("/api/dsh-super-agents/run", {
      method: "POST",
      body: { agentId, prompt },
    });
  }

  /** 取消运行中/排队的 agent run（计划推进超时回收用）。 */
  async cancelRun(runId: string): Promise<void> {
    await this.request("/api/dsh-super-agents/run-cancel", { method: "POST", body: { runId } });
  }

  async runDetail(runId: string): Promise<BridgeRunDetail> {
    return this.request<BridgeRunDetail>(`/api/dsh-super-agents/run-detail?runId=${encodeURIComponent(runId)}`);
  }

  /** 全局暂停/恢复认知调度（确定性 SQL 任务不受影响，SDD-003 §7）。 */
  async setPaused(paused: boolean): Promise<void> {
    // 基础设施层的 pause/resume 走 sa_health 工具；HTTP 面用 state 观察。
    // 桥侧提供 pause 端点兼容：若插件未提供则抛 AGENT_UNAVAILABLE。
    await this.request("/api/dsh-super-agents/pause", { method: "POST", body: { paused } });
  }
}
