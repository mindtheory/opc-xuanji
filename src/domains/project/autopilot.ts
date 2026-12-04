/**
 * 项目自动驾驶（SRS-105 REQ-PRJ-027..030、REQ-PRJ-036..039）：
 * 新建项目时填写版本库 → 自动检出（Git 浅克隆 / SVN checkout）→ 静态扫描（不执行仓库代码）→
 * 回填项目档案（语言/框架/结构/测试/CI/许可/项目描述）→ 生成开发/测试/部署计划 →
 * 仅把需要老板裁决的事项（许可、测试基线、CI、生产目标、技术栈歧义）推入裁决队列。
 *
 * 控制台（REQ-PRJ-037..039）：每次 bootstrap 写 stat.project_autopilot_run 执行记录与阶段进度，
 * 供页面展示「当前执行 / 执行记录 / 状态」；项目可归档；描述与计划基于检出内容（README/清单/目录/脚本）生成。
 *
 * 边界：只读仓库文件，不安装依赖、不构建、不运行任何仓库脚本；凭据只接受 env: 引用且不落日志；
 * SVN 检出依赖 subversion ≥1.10（svn checkout / svn info），svn 缺失时降级为裁决；
 * 生产部署仍须人工审批，本服务只生成计划与测试环境登记。
 */
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readdir, readFile, rm, writeFile, stat as fsStat } from "node:fs/promises";
import { homedir, hostname, networkInterfaces, tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import type { Pool } from "../../db/pool.ts";
import type { AuditService } from "../../audit/audit.ts";
import { OpcError, ERR } from "../../platform/errors.ts";
import type { WechatPushService } from "../../notify/wechat.ts";

type Row = Record<string, unknown>;

const exec = promisify(execFile);
const AUTH_REF = /^(env|secret|vault|ssh-agent):[A-Za-z0-9_./-]+$/;
const MAX_FILES = 2000;
const MAX_STRUCTURE = 120;
const SKIP_DIRS = new Set([".git", ".svn", ".hg", "node_modules", "dist", "build", "target", "vendor", "__pycache__", ".next", ".venv", "coverage", "out"]);

const LANG_BY_EXT: Record<string, string> = {
  ".ts": "typescript", ".tsx": "typescript", ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
  ".py": "python", ".go": "go", ".java": "java", ".kt": "kotlin", ".rs": "rust", ".php": "php", ".rb": "ruby",
  ".cs": "csharp", ".c": "c", ".h": "c", ".cpp": "cpp", ".hpp": "cpp", ".vue": "vue", ".svelte": "svelte",
  ".sql": "sql", ".sh": "shell", ".md": "markdown", ".html": "html", ".css": "css", ".scss": "css", ".yml": "yaml", ".yaml": "yaml",
};

const MANIFEST_NAMES = new Set([
  "package.json", "pnpm-lock.yaml", "package-lock.json", "yarn.lock", "tsconfig.json",
  "pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "gradle.properties",
  "requirements.txt", "pyproject.toml", "poetry.lock", "setup.py", "Pipfile",
  "go.mod", "go.sum", "Cargo.toml", "Cargo.lock", "composer.json", "Gemfile",
  "Dockerfile", "docker-compose.yml", "docker-compose.yaml", ".gitlab-ci.yml", "Jenkinsfile", "Makefile", "README.md", "LICENSE", "LICENSE.md",
]);

const FRAMEWORKS: Array<[RegExp, string]> = [
  [/^react$|^react-dom$/, "react"], [/^vue$/, "vue"], [/^next$/, "next"], [/^nuxt$/, "nuxt"],
  [/^@nestjs\/core$/, "nestjs"], [/^express$/, "express"], [/^fastify$/, "fastify"], [/^koa$/, "koa"],
  [/^spring-boot-starter/, "spring-boot"], [/^django$/, "django"], [/^fastapi$/, "fastapi"], [/^flask$/, "flask"],
  [/^gin$|^github\.com\/gin-gonic\/gin$/, "gin"], [/^actix-web$/, "actix"],
];

const CODE_LANGUAGES = new Set(["typescript", "javascript", "python", "go", "java", "kotlin", "rust", "php", "ruby", "csharp", "c", "cpp", "vue", "svelte", "sql", "shell"]);

export interface RepositoryInput {
  url: string;
  branch?: string;
  authRef?: string;
  kind?: string;
  revision?: string;
  name?: string;
}

/** 计划执行器对「编码 agent」的最小端口（SuperAgentService 实现；测试可注入假实现）。 */
export interface CodingAgentPort {
  ensureCodingAgent(input: { projectId: number; cwd: string }): Promise<{ agentId: string }>;
  dispatchCoding(agentId: string, prompt: string): Promise<{ runId: string }>;
  codingResult(runId: string): Promise<{ status: string; head: string; artifact: string }>;
  cancelCoding(runId: string): Promise<void>;
}

type VcsKind = "git" | "svn";

function str(value: unknown, field: string, required = true): string | null {
  if (value === undefined || value === null || value === "") {
    if (required) throw new OpcError(ERR.AUTO_INVALID, `${field} 必须是非空字符串`, 400);
    return null;
  }
  if (typeof value !== "string") throw new OpcError(ERR.AUTO_INVALID, `${field} 必须是字符串`, 400);
  return value.trim();
}

/** 版本库类型：显式 kind 优先；svn://、svn+ssh:// 推断 SVN；其余默认 Git（公司主用 SVN 时可显式传 kind）。 */
function repoKind(repo: RepositoryInput): VcsKind {
  if (repo.kind === undefined || repo.kind === null || repo.kind === "") {
    return /^svn(\+ssh)?:\/\//i.test(repo.url) ? "svn" : "git";
  }
  const kind = str(repo.kind, "kind") as string;
  if (kind !== "git" && kind !== "svn") throw new OpcError(ERR.AUTO_INVALID, `kind 取值非法：${kind}`, 400);
  return kind;
}

function repoUrl(value: unknown, kind: VcsKind): string {
  const url = str(value, "repositoryUrl") as string;
  if (kind === "svn") {
    // 公司 SVN 路径常含空格与中文（如 `产品设计/天元数智/OPC-玄机 · 一人公司中枢`）：URL 作为单个 argv 传给 svn，允许空格
    const ok = /^(https?|svn|svn\+ssh|file):\/\/[^\n\r]+$/i.test(url) || /^\/[^\n\r]+$/.test(url);
    if (!ok) throw new OpcError(ERR.AUTO_INVALID, `SVN 版本库地址非法（支持 svn://、svn+ssh://、http(s)://、file://、本地路径）：${url.slice(0, 120)}`, 400);
    return url;
  }
  const ok = /^https?:\/\/\S+$/i.test(url) || /^git@[^:\s]+:\S+$/i.test(url) || /^ssh:\/\/\S+$/i.test(url) || /^file:\/\/\S+$/i.test(url) || /^\/[^\s]+$/.test(url);
  if (!ok) throw new OpcError(ERR.AUTO_INVALID, `版本库地址非法（支持 https/ssh/git@/file:///本地路径）：${url.slice(0, 120)}`, 400);
  return url;
}

/** SVN 修订号：HEAD 或数字（可带 r 前缀）；缺省 HEAD。 */
function svnRevision(value: string | undefined): string {
  if (value === undefined || value === null || value === "") return "HEAD";
  const raw = str(value, "revision") as string;
  if (raw.toUpperCase() === "HEAD") return "HEAD";
  const matched = /^r?(\d{1,12})$/i.exec(raw);
  if (matched === null) throw new OpcError(ERR.AUTO_INVALID, `revision 只支持 HEAD 或数字修订号（如 12345 / r12345）：${raw.slice(0, 40)}`, 400);
  return matched[1];
}

/** SVN 主干/分支：相对 URI 片段拼到版本库地址后；绝对 URL（含 scheme）直接使用。 */
function svnCheckoutUrl(url: string, branch: string | null): string {
  if (branch === null || branch.trim() === "") return url;
  const value = branch.trim();
  if (/^(https?|svn|svn\+ssh|file):\/\//i.test(value)) return value;
  return `${url.replace(/\/+$/, "")}/${value.replace(/^\/+/, "")}`;
}

/** 从版本库地址取主机名（svn://、svn+ssh://、http(s):// 均可；本地路径/file:// 无主机）。 */
function svnHost(url: string): string | null {
  try {
    const host = new URL(url).hostname;
    return host === "" ? null : host.toLowerCase();
  } catch {
    return null;
  }
}

function ciDate(daysFromNow: number): string {
  const date = new Date(Date.now() + daysFromNow * 86_400_000);
  return date.toISOString().slice(0, 10);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 自动驾驶全局初始设置（存 ref.shared_setting，键 autopilot.settings；老板可在页面改）。 */
export type AutopilotSettings = {
  /** 并发推进的项目数（1–8）：一轮定时任务同时推进几个项目。 */
  parallelProjects: number;
  /** 是否按时间表推进：true=按计划阶段/里程碑日期推进，未到开工日期的阶段挂起等待；false=全速，上一步完成立即做下一步（默认）。 */
  followSchedule: boolean;
  /** 全速模式：每个项目每轮最多推进的步数（1–5），越大越快。 */
  stepsPerTick: number;
}

export const AUTOPILOT_SETTINGS_KEY = "autopilot.settings";

export const AUTOPILOT_SETTINGS_DEFAULTS: AutopilotSettings = { parallelProjects: 2, followSchedule: false, stepsPerTick: 3 };

function normalizeSettings(raw: Row | null | undefined): AutopilotSettings {
  const src = (raw ?? {}) as Row;
  const parallel = Number(src.parallelProjects);
  const steps = Number(src.stepsPerTick);
  return {
    parallelProjects: Number.isFinite(parallel) ? clamp(Math.round(parallel), 1, 8) : AUTOPILOT_SETTINGS_DEFAULTS.parallelProjects,
    followSchedule: typeof src.followSchedule === "boolean" ? src.followSchedule : AUTOPILOT_SETTINGS_DEFAULTS.followSchedule,
    stepsPerTick: Number.isFinite(steps) ? clamp(Math.round(steps), 1, 5) : AUTOPILOT_SETTINGS_DEFAULTS.stepsPerTick,
  };
}

/** 自动驾驶阶段（顺序即页面步骤条顺序）；done 为收尾标记。 */
const AUTOPILOT_STAGES: ReadonlyArray<{ key: string; label: string }> = [
  { key: "register", label: "登记版本库" },
  { key: "checkout", label: "检出" },
  { key: "scan", label: "静态扫描" },
  { key: "profile", label: "回填档案" },
  { key: "scaffold", label: "代码骨架" },
  { key: "pipeline", label: "测试流水线" },
  { key: "plans", label: "生成计划" },
  { key: "deploy", label: "测试环境发布" },
  { key: "decisions", label: "裁决入队" },
  { key: "done", label: "完成" },
];

// 计划自动推进的任务清单与交付物（写入检出目录 docs/autopilot/，存在即视为该任务完成）
const PLAN_TASK_STAGES: ReadonlyArray<{ key: string; label: string }> = [
  { key: "freeze", label: "需求与范围冻结" },
  { key: "design", label: "架构与接口设计" },
  { key: "build", label: "开发实现（编码 agent）" },
  { key: "verify", label: "联调与测试" },
  { key: "release", label: "发布上线" },
];
const PLAN_ARTIFACT: Record<string, string> = {
  freeze: "docs/autopilot/scope.md",
  design: "docs/autopilot/architecture.md",
  build: "docs/autopilot/build.md",
  verify: "docs/autopilot/test-report.md",
  release: "docs/autopilot/release.md",
};
const PLAN_MILESTONE_NAME: Record<string, string> = {
  freeze: "需求与范围冻结",
  design: "架构与接口设计",
  build: "开发实现",
  verify: "联调与测试",
  release: "发布上线",
};

async function fileExists(path: string): Promise<boolean> {
  return fsStat(path).then(() => true).catch(() => false);
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map((item) => (item !== null && typeof item === "object" ? JSON.stringify(item) : String(item))).filter((item) => item !== "")
    : [];
}

const STATUS_LABELS: Record<string, string> = {
  not_started: "未接入",
  running: "运行中",
  waiting_decision: "待裁决",
  failed: "执行失败",
  ready: "计划就绪",
  archived: "已归档",
};

const README_CANDIDATES = ["README.md", "README", "readme.md", "README.markdown", "README.txt", "readme.txt"];

interface AutopilotStep {
  stage: string;
  label: string;
  status: "pending" | "running" | "ok" | "failed" | "skipped";
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  detail: string | null;
  /** 计划推进的机器可读状态（如等待中的编码 agent runId）；展示仍用 detail。 */
  data?: Row;
}

function stageLabelOf(stage: string): string {
  const found = AUTOPILOT_STAGES.find((item) => item.key === stage);
  return found === undefined ? stage : found.label;
}

function durationBetween(start: unknown, end: unknown): number | null {
  if (start === null || start === undefined || end === null || end === undefined) return null;
  const from = start instanceof Date ? start.getTime() : Date.parse(String(start));
  const to = end instanceof Date ? end.getTime() : Date.parse(String(end));
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return null;
  return to - from;
}

/** 状态口径：已归档 > 运行中 > 待裁决 > 最近一次失败 > 计划就绪 > 未接入。 */
function deriveAutopilotStatus(input: {
  archived: boolean;
  currentRun: Row | null;
  latestRun: Row | null;
  pendingDecisions: number;
  planCount: number;
}): string {
  if (input.archived) return "archived";
  if (input.currentRun !== null) return "running";
  if (input.latestRun !== null && input.latestRun.status === "failed") return "failed";
  if (input.pendingDecisions > 0) return "waiting_decision";
  if (input.planCount > 0) return "ready";
  return "not_started";
}

function mapRunRow(row: Row): Row {
  const startedAt = row.started_at ?? null;
  const endedAt = row.ended_at ?? null;
  return {
    id: Number(row.id),
    trigger: row.trigger ?? "manual",
    status: row.status ?? "ok",
    stage: row.stage ?? "done",
    stageLabel: row.stage_label ?? stageLabelOf(String(row.stage ?? "done")),
    steps: Array.isArray(row.steps) ? row.steps : [],
    result: row.result ?? null,
    error: row.error ?? null,
    checkoutId: row.checkout_id === null || row.checkout_id === undefined ? null : Number(row.checkout_id),
    startedAt,
    endedAt,
    durationMs: durationBetween(startedAt, endedAt),
  };
}

/** 计划自动推进的执行摘要（result.tasks 优先，运行中回退 steps；供 summary 展示）。 */
function planExecutionOf(row: Row): Row {
  const result = (row.result ?? {}) as Row;
  const steps = Array.isArray(row.steps) ? (row.steps as AutopilotStep[]) : [];
  const tasks = Array.isArray(result.tasks)
    ? (result.tasks as Row[])
    : steps
        .filter((step) => PLAN_ARTIFACT[step.stage] !== undefined)
        .map((step) => ({ key: step.stage, title: step.label, status: step.status, detail: step.detail }));
  const okCount = tasks.filter((task) => task.status === "ok").length;
  return {
    id: Number(row.id),
    status: row.status ?? "running",
    startedAt: row.started_at ?? null,
    endedAt: row.ended_at ?? null,
    completed: result.completed === true,
    blocked: result.blocked === true,
    blockTopic: result.blockTopic ?? null,
    nextTask: result.nextTask ?? null,
    percent: tasks.length === 0 ? 0 : Math.round((okCount / tasks.length) * 100),
    tasks,
  };
}

/** README 解析：取标题与首段正文，去掉徽章/图片/代码块/链接语法，供项目描述与档案使用。 */
function parseReadme(raw: string): { title: string | null; excerpt: string | null; description: string | null } {
  const text = raw.slice(0, 20_000);
  const titleMatch = /^#{1,2}[ \t]+(.+)$/m.exec(text);
  const title = titleMatch === null ? null : sanitizeInline(titleMatch[1]).slice(0, 120);
  const cleaned = text
    .replace(/```[\s\S]*?```/g, "\n\n")
    .replace(/^[ \t]*\[!\[[^\]]*\]\([^)]*\)[ \t]*$/gm, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/```[a-zA-Z0-9_-]*/g, "")
    .replace(/^#{1,6}[ \t]+.*$/gm, "");
  const paragraphs = cleaned
    .split(/\n{2,}/)
    .map((part) => part.split("\n").map((line) => line.replace(/^[ \t#>*+-]+/, "").trim()).filter((line) => line !== "").join(" "))
    .map((part) => part.trim())
    .filter((part) => part.length >= 6 && !/^[=~_[\]()\-|:.,;!?'"`\s]+$/.test(part) && !/^\[?!\[/.test(part));
  const first = paragraphs.length > 0 ? paragraphs[0] : null;
  const merged = paragraphs.slice(0, 2).join(" ");
  return {
    title: title === null || title === "" ? null : title,
    excerpt: merged === "" ? null : merged.slice(0, 600),
    description: first === null ? null : first.slice(0, 200),
  };
}

function sanitizeInline(value: string): string {
  return value.replace(/[`*_#[\]()<>]/g, "").replace(/\s+/g, " ").trim();
}

/** 从构建清单里取项目描述（README 缺失时的兜底口径）。 */
async function manifestDescription(dir: string, manifests: string[]): Promise<{ description: string; source: string } | null> {
  if (manifests.includes("package.json")) {
    const raw = await readFile(join(dir, "package.json"), "utf8").catch(() => "");
    try {
      const pkg = JSON.parse(raw) as { description?: unknown };
      if (typeof pkg.description === "string" && pkg.description.trim() !== "") {
        return { description: pkg.description.trim().slice(0, 200), source: "package.json" };
      }
    } catch { /* 清单损坏时继续尝试其他清单 */ }
  }
  if (manifests.includes("pom.xml")) {
    const raw = await readFile(join(dir, "pom.xml"), "utf8").catch(() => "");
    const matched = /<description>([\s\S]{1,2000}?)<\/description>/i.exec(raw);
    if (matched !== null) {
      const value = sanitizeInline(matched[1]);
      if (value !== "") return { description: value.slice(0, 200), source: "pom.xml" };
    }
  }
  if (manifests.includes("pyproject.toml")) {
    const raw = await readFile(join(dir, "pyproject.toml"), "utf8").catch(() => "");
    const matched = /^description\s*=\s*["']([^"']+)["']/m.exec(raw);
    if (matched !== null && matched[1].trim() !== "") return { description: matched[1].trim().slice(0, 200), source: "pyproject.toml" };
  }
  if (manifests.includes("Cargo.toml")) {
    const raw = await readFile(join(dir, "Cargo.toml"), "utf8").catch(() => "");
    const matched = /^description\s*=\s*["']([^"']+)["']/m.exec(raw);
    if (matched !== null && matched[1].trim() !== "") return { description: matched[1].trim().slice(0, 200), source: "Cargo.toml" };
  }
  if (manifests.includes("setup.py")) {
    const raw = await readFile(join(dir, "setup.py"), "utf8").catch(() => "");
    const matched = /description\s*=\s*["']([^"']+)["']/i.exec(raw);
    if (matched !== null && matched[1].trim() !== "") return { description: matched[1].trim().slice(0, 200), source: "setup.py" };
  }
  return null;
}


export class ProjectAutopilotService {
  private readonly pool: Pool;
  private readonly audit: AuditService;
  private readonly wechat: WechatPushService | undefined;
  private readonly agents: CodingAgentPort | undefined;

  constructor(pool: Pool, audit: AuditService, wechat?: WechatPushService, agents?: CodingAgentPort) {
    this.pool = pool;
    this.audit = audit;
    this.wechat = wechat;
    this.agents = agents;
  }

  private async record(action: string, projectId: number, payload: unknown): Promise<void> {
    await this.audit.record({ actor: "boss", action, result: "ok", objectType: "Project", objectId: String(projectId), payload });
  }

  private async assertProject(projectId: number): Promise<void> {
    const result = await this.pool.query("SELECT 1 FROM biz.project WHERE id = $1", [projectId]);
    if (result.rows.length === 0) throw new OpcError(ERR.AUTO_INVALID, `项目不存在：${projectId}`, 404);
  }

  private workspaceRoot(): string {
    // 默认落在用户目录（根分区），避免 /tmp 这类小分区被克隆撑满；可用 OPC_WORKSPACE_ROOT 覆盖
    return process.env.OPC_WORKSPACE_ROOT?.trim() || join(homedir(), ".opc-workspaces");
  }

  // ---------------------------------------------------------------- 版本库登记

  private async registerRepository(projectId: number, repo: RepositoryInput, kind: VcsKind): Promise<Row> {
    const url = repoUrl(repo.url, kind);
    const name = repo.name?.trim() || url.split("/").filter(Boolean).pop()?.replace(/\.git$/, "") || "repository";
    const authRef = repo.authRef === undefined ? null : str(repo.authRef, "authRef") as string;
    if (authRef !== null && !AUTH_REF.test(authRef)) {
      throw new OpcError(ERR.AUTO_CRED, "authRef 只接受 env:/secret:/vault:/ssh-agent: 引用", 400);
    }
    const existing = await this.pool.query<{ id: string }>(
      "SELECT id FROM ref.code_repository WHERE project_id = $1 AND url = $2 ORDER BY id LIMIT 1",
      [projectId, url],
    );
    if (existing.rows.length > 0) {
      // 重复执行：复用已登记的版本库，不重复建行（已建项目接入自动驾驶时很关键）；kind 以本次入参为准
      await this.pool.query(
        `UPDATE ref.code_repository
         SET sync_status = 'pending', kind = $2, default_ref = COALESCE($3, default_ref), auth_ref = COALESCE($4, auth_ref)
         WHERE id = $1`,
        [Number(existing.rows[0].id), kind, repo.branch ?? null, authRef],
      );
      return { id: existing.rows[0].id, reused: true, kind };
    }
    const inserted = await this.pool.query(
      `INSERT INTO ref.code_repository (project_id, name, kind, url, default_ref, auth_ref, sync_mode, sync_status)
       VALUES ($1,$2,$3,$4,$5,$6,'manual','pending') RETURNING id`,
      [projectId, name.slice(0, 120), kind, url, repo.branch ?? null, authRef],
    );
    return { id: String((inserted.rows[0] as Row).id), reused: false, kind };
  }

  // ---------------------------------------------------------------- 检出

  private async checkout(projectId: number, repositoryId: number, repo: RepositoryInput, kind: VcsKind): Promise<Row> {
    const url = repoUrl(repo.url, kind);
    const branch = repo.branch === undefined ? null : str(repo.branch, "branch") as string;
    const authRef = repo.authRef === undefined ? null : str(repo.authRef, "authRef") as string;
    // 修订号只对 SVN 生效：Git 传 revision 直接 400，避免静默忽略；非法修订号同样在落失败记录前拒绝
    const revision = kind === "svn" ? svnRevision(repo.revision) : null;
    if (kind === "git" && repo.revision !== undefined && repo.revision !== "") {
      throw new OpcError(ERR.AUTO_INVALID, "revision 仅用于 SVN 版本库", 400);
    }
    const root = this.workspaceRoot();
    const dir = join(root, `project-${projectId}-${Date.now()}`);
    await mkdir(root, { recursive: true });

    let askpass: string | null = null;
    const startedAt = new Date();
    try {
      let commitSha: string | null = null;
      let svnRev: string | null = null;
      let checkoutUrl = url;
      if (kind === "svn") {
        const svn = await this.svnCheckout(projectId, repo, branch, revision as string, dir);
        checkoutUrl = svn.url;
        svnRev = svn.revision;
      } else {
        const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1" };
        let token: string | null = null;
        if (authRef !== null) {
          if (!authRef.startsWith("env:")) throw new OpcError(ERR.AUTO_CRED, "自动检出暂只支持 env: 凭据引用", 400);
          token = process.env[authRef.slice("env:".length)] ?? null;
          if (token === null || token === "") throw new OpcError(ERR.AUTO_CRED, `凭据环境变量未设置：${authRef}`, 400);
        } else if (/github\.com/i.test(url)) {
          // 未显式给凭据的 GitHub 仓库（私有仓常见）：回退用服务自带的运维 token，
          // 避免 git 在无 TTY 下报 "could not read Username"（新建 git 项目 502 的根因）。
          token = process.env.OPC_GITHUB_TOKEN?.trim() || null;
        }
        if (token !== null) {
          askpass = join(tmpdir(), `opc-askpass-${Date.now()}-${Math.random().toString(36).slice(2)}.sh`);
          await writeFile(askpass, '#!/bin/sh\ncase "$1" in *[Uu]sername*) echo "x-access-token";; *) echo "${OPC_CLONE_TOKEN}";; esac\n', { mode: 0o700 });
          env.GIT_ASKPASS = askpass;
          env.GIT_ASKPASS_REQUIRE = "force";
          env.OPC_CLONE_TOKEN = token;
        }
        await exec("git", ["clone", "--depth", "1", ...(branch === null ? [] : ["--branch", branch]), url, dir], { env, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
        const rev = await exec("git", ["-C", dir, "rev-parse", "HEAD"], { timeout: 15_000 });
        commitSha = rev.stdout.trim();
      }
      const measured = await this.measure(dir);
      const row = await this.pool.query(
        `INSERT INTO ref.project_checkout (project_id, repository_id, url, branch, vcs_kind, commit_sha, revision, workspace_path, file_count, size_bytes, status, checked_out_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'ok',$11) RETURNING id`,
        [projectId, repositoryId, checkoutUrl, branch, kind, commitSha, svnRev, dir, measured.files, measured.bytes, startedAt],
      );
      await this.record("project.autopilot.checkout", projectId, { url: checkoutUrl, vcs: kind, branch, commitSha, revision: svnRev, files: measured.files });
      return { id: String((row.rows[0] as Row).id), dir, commitSha, revision: svnRev, branch, files: measured.files, bytes: measured.bytes, status: "ok" };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const detail = message.split("\n").slice(0, 3).join(" ").slice(0, 300);
      await this.pool.query(
        `INSERT INTO ref.project_checkout (project_id, repository_id, url, branch, vcs_kind, status, error, checked_out_at)
         VALUES ($1,$2,$3,$4,$5,'failed',$6,$7)`,
        [projectId, repositoryId, url, branch, kind, `检出失败：${detail}`, startedAt],
      );
      if (error instanceof OpcError) throw error;
      throw new OpcError(ERR.AUTO_CHECKOUT, `检出失败：${detail}`, 502);
    } finally {
      if (askpass !== null) await rm(askpass, { force: true });
    }
  }

  /** SVN 环境：沿用宿主 PATH/HOME/ssh-agent；语言固定 C.UTF-8，保证 svn 输出可解析。 */
  private svnEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env.HOME ?? tmpdir(),
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    };
    if (process.env.SSH_AUTH_SOCK !== undefined) env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
    return env;
  }

  /**
   * 带 stdin 的子进程执行（SVN 口令经 `--password-from-stdin` 传入，不出现在 argv/日志）。
   * 失败时只保留 stderr 末尾三行，避免把大段输出写进调用方。
   */
  private runSvn(args: string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number; stdin?: string }): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn("svn", args, { env: options.env, stdio: ["pipe", "pipe", "pipe"] });
      // svn checkout 会把每个文件的 "A path" 写到 stdout；不排空会写满 64KB 管道缓冲而阻塞，大仓库必然超时
      child.stdout.resume();
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`svn 超时（${Math.round(options.timeoutMs / 1000)}s）`));
      }, options.timeoutMs);
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("error", (error) => { clearTimeout(timer); reject(error); });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`svn 退出码 ${code}：${stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300)}`));
      });
      if (options.stdin !== undefined) child.stdin.write(options.stdin);
      child.stdin.end();
    });
  }

  /** SVN 检出：subversion ≥1.10；branch 为主干/分支路径或绝对 URL；revision=HEAD|数字。 */
  private async svnCheckout(projectId: number, repo: RepositoryInput, branch: string | null, revision: string, dir: string): Promise<{ url: string; revision: string }> {
    const env = this.svnEnv();
    try {
      await exec("svn", ["--version", "--quiet"], { env, timeout: 15_000 });
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "ENOENT") {
        // 降级为裁决：把「检出主机缺 svn」交给老板安排安装，而不是让项目静默失败
        await this.recordDecision(projectId, {
          topic: "svn_client",
          question: "检出主机未安装 svn 客户端（subversion ≥1.10）：安装后才能检出公司 SVN 版本库，是否安排安装？",
          riskLevel: "high",
          options: [
            { label: "安装 subversion", impact: "在检出主机执行 apt-get install subversion（≥1.10）后重试" },
            { label: "改用 Git 镜像", impact: "公司以 SVN 为准，镜像会产生双份维护" },
          ],
          payload: { url: repo.url, vcs: "svn" },
        });
        throw new OpcError(ERR.AUTO_CHECKOUT, "检出失败：检出主机未安装 svn 客户端（subversion ≥1.10），安装后重试", 502);
      }
      const detail = error instanceof Error ? error.message.split("\n")[0].slice(0, 200) : String(error).slice(0, 200);
      throw new OpcError(ERR.AUTO_CHECKOUT, `检出失败：svn 客户端不可用（${detail}）`, 502);
    }
    const checkoutUrl = svnCheckoutUrl(repo.url, branch);
    const args = ["checkout", "--quiet", "--non-interactive", "--no-auth-cache"];
    if (revision !== "HEAD") args.push("--revision", revision);
    let stdin: string | undefined;
    const authRef = this.svnAuthRef(repo, checkoutUrl);
    if (authRef !== undefined) {
      if (!authRef.startsWith("env:")) throw new OpcError(ERR.AUTO_CRED, "自动检出暂只支持 env: 凭据引用", 400);
      const token = process.env[authRef.slice("env:".length)];
      if (!token) throw new OpcError(ERR.AUTO_CRED, `凭据环境变量未设置：${authRef}`, 400);
      const username = process.env.OPC_SVN_USERNAME?.trim() || "opc";
      args.push("--username", username, "--password-from-stdin");
      stdin = token;
    }
    args.push(checkoutUrl, dir);
    await this.runSvn(args, { env, timeoutMs: 180_000, stdin });
    const info = await exec("svn", ["info", "--non-interactive", "--show-item", "revision", dir], { env, timeout: 15_000 });
    const actual = info.stdout.trim();
    return { url: checkoutUrl, revision: /^\d+$/.test(actual) ? actual : revision };
  }

  /**
   * SVN 凭据引用：显式 authRef 优先；未填时若服务环境设置了 OPC_SVN_PASSWORD 且目标主机在
   * OPC_SVN_TRUSTED_HOSTS 白名单内，则自动使用 env:OPC_SVN_PASSWORD，避免口令被送往白名单之外的 URL。
   */
  private svnAuthRef(repo: RepositoryInput, checkoutUrl: string): string | undefined {
    if (repo.authRef !== undefined && repo.authRef !== "") return repo.authRef;
    if (!process.env.OPC_SVN_PASSWORD) return undefined;
    const host = svnHost(checkoutUrl);
    if (host === null) return undefined;
    const trusted = (process.env.OPC_SVN_TRUSTED_HOSTS ?? "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item !== "");
    return trusted.includes(host) ? "env:OPC_SVN_PASSWORD" : undefined;
  }

  private async measure(dir: string): Promise<{ files: number; bytes: number }> {
    let files = 0;
    let bytes = 0;
    const walk = async (current: string): Promise<void> => {
      if (files >= MAX_FILES) return;
      const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (files >= MAX_FILES) return;
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          await walk(join(current, entry.name));
        } else if (entry.isFile()) {
          files += 1;
          const info = await fsStat(join(current, entry.name)).catch(() => null);
          if (info !== null) bytes += info.size;
        }
      }
    };
    await walk(dir);
    return { files, bytes };
  }

  // ---------------------------------------------------------------- 静态扫描

  private async scan(dir: string): Promise<Row> {
    const languages: Record<string, number> = {};
    const manifests: string[] = [];
    const tests: string[] = [];
    const ci: string[] = [];
    const structure: string[] = [];
    const topFiles: Record<string, number> = {};
    const topLoc: Record<string, number> = {};
    const docs: string[] = [];
    const rootFiles: string[] = [];
    let loc = 0;
    let fileCount = 0;

    const walk = async (current: string, depth: number): Promise<void> => {
      if (fileCount >= MAX_FILES) return;
      const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (fileCount >= MAX_FILES) return;
        const full = join(current, entry.name);
        const rel = full.slice(dir.length + 1);
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          if (["test", "tests", "spec", "__tests__", "integration"].includes(entry.name)) tests.push(rel);
          if (rel.split("/").length <= 2) structure.push(rel);
          if (rel.startsWith("docs/") || rel === "docs") { /* docs 目录在文件分支收集 */ }
          await walk(full, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        fileCount += 1;
        if (depth === 0) rootFiles.push(entry.name);
        const top = rel.includes("/") ? rel.split("/")[0] : "(root)";
        topFiles[top] = (topFiles[top] ?? 0) + 1;
        if (rel.endsWith(".md") && (rel.startsWith("docs/") || rel.includes("/docs/"))) docs.push(rel);
        const ext = extname(entry.name).toLowerCase();
        if (LANG_BY_EXT[ext] !== undefined) languages[LANG_BY_EXT[ext]] = (languages[LANG_BY_EXT[ext]] ?? 0) + 1;
        if (MANIFEST_NAMES.has(entry.name)) manifests.push(rel);
        if (/\.(test|spec)\.(js|ts|jsx|tsx|mjs|py|go|java|rs)$/.test(entry.name)) tests.push(rel);
        if (rel.startsWith(".github/workflows/") || /^(.gitlab-ci.yml|Jenkinsfile)$/.test(entry.name)) ci.push(rel);
        if (CODE_LANGUAGES.has(LANG_BY_EXT[ext] ?? "")) {
          const text = await readFile(full, "utf8").catch(() => "");
          const lines = text.split("\n").length;
          loc += lines;
          topLoc[top] = (topLoc[top] ?? 0) + lines;
        }
      }
    };
    await walk(dir, 0);

    const stack = await this.detectStack(dir, manifests, languages);
    const content = await this.extractContent(dir, manifests, structure, topFiles, topLoc, docs, rootFiles);
    return { languages, manifests, structure: structure.slice(0, MAX_STRUCTURE), tests: [...new Set(tests)].slice(0, 200), ci, stack, loc, fileCount, content };
  }

  /** 项目内容抽取（只读）：README/清单描述、模块规模、脚本、文档、Docker/许可/环境样例。 */
  private async extractContent(dir: string, manifests: string[], structure: string[], topFiles: Record<string, number>, topLoc: Record<string, number>, docs: string[], rootFiles: string[]): Promise<Row> {
    let description: string | null = null;
    let descriptionSource: string | null = null;
    let readmeTitle: string | null = null;
    let readmeExcerpt: string | null = null;
    for (const name of README_CANDIDATES) {
      const exists = await fsStat(join(dir, name)).then((info) => info.isFile()).catch(() => false);
      if (!exists) continue;
      const raw = await readFile(join(dir, name), "utf8").catch(() => "");
      const parsed = parseReadme(raw);
      readmeTitle = parsed.title;
      readmeExcerpt = parsed.excerpt;
      if (parsed.description !== null) {
        description = parsed.description;
        descriptionSource = name;
      }
      break;
    }
    if (description === null) {
      const fromManifest = await manifestDescription(dir, manifests);
      if (fromManifest !== null) {
        description = fromManifest.description;
        descriptionSource = fromManifest.source;
      }
    }
    const modules = Object.entries(topFiles)
      .filter(([name]) => name !== "(root)")
      .map(([name, files]) => ({ name, files, loc: topLoc[name] ?? 0 }))
      .sort((a, b) => b.loc - a.loc || b.files - a.files)
      .slice(0, 30);
    const scripts = await this.packageScripts(dir, manifests);
    return {
      description,
      descriptionSource,
      readmeTitle,
      readmeExcerpt,
      modules,
      scripts,
      docs: [...new Set(docs)].slice(0, 40),
      docker: manifests.some((item) => item === "Dockerfile" || item.startsWith("docker-compose")),
      license: manifests.some((item) => item === "LICENSE" || item === "LICENSE.md"),
      envExample: rootFiles.some((name) => [".env.example", ".env.sample", "env.example", ".env.template"].includes(name)),
      structure: structure.slice(0, MAX_STRUCTURE),
    };
  }

  private async packageScripts(dir: string, manifests: string[]): Promise<Record<string, string> | null> {
    if (!manifests.includes("package.json")) return null;
    const raw = await readFile(join(dir, "package.json"), "utf8").catch(() => "");
    try {
      const pkg = JSON.parse(raw) as { scripts?: Record<string, unknown> };
      if (pkg.scripts === undefined || pkg.scripts === null) return null;
      const scripts: Record<string, string> = {};
      for (const [key, value] of Object.entries(pkg.scripts)) if (typeof value === "string") scripts[key] = value;
      return Object.keys(scripts).length === 0 ? null : scripts;
    } catch {
      return null;
    }
  }

  private async detectStack(dir: string, manifests: string[], languages: Record<string, number>): Promise<Row> {
    // 主语言只看代码语言：README/文档的 markdown 不能盖过 javascript，否则技术栈口径失真
    const sorted = Object.entries(languages).filter(([name]) => CODE_LANGUAGES.has(name)).sort((a, b) => b[1] - a[1]);
    const primary = sorted.length === 0 ? null : sorted[0][0];
    const frameworks: string[] = [];
    let packageManager: string | null = null;
    if (manifests.includes("pnpm-lock.yaml")) packageManager = "pnpm";
    else if (manifests.includes("yarn.lock")) packageManager = "yarn";
    else if (manifests.includes("package-lock.json") || manifests.includes("package.json")) packageManager = "npm";

    if (manifests.includes("package.json")) {
      const raw = await readFile(join(dir, "package.json"), "utf8").catch(() => "");
      try {
        const pkg = JSON.parse(raw) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
        const deps = Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) });
        for (const [pattern, name] of FRAMEWORKS) if (deps.some((dep) => pattern.test(dep))) frameworks.push(name);
      } catch { /* 解析失败不阻断扫描 */ }
    }
    if (manifests.includes("pom.xml") || manifests.includes("build.gradle") || manifests.includes("build.gradle.kts")) frameworks.push("jvm");
    if (manifests.includes("pyproject.toml") || manifests.includes("requirements.txt")) frameworks.push("python");
    if (manifests.includes("go.mod")) frameworks.push("go");
    if (manifests.includes("Cargo.toml")) frameworks.push("rust");
    return { frameworks: [...new Set(frameworks)], packageManager, primary };
  }

  // ---------------------------------------------------------------- 回填档案与计划

  private async applyProfile(projectId: number, repo: RepositoryInput, checkout: Row, scan: Row, kind: VcsKind): Promise<void> {
    const content = (scan.content ?? {}) as Row;
    const stack = scan.stack as Row;
    const techStack = { primaryLanguage: stack.primary ?? null, languages: scan.languages, frameworks: stack.frameworks, packageManager: stack.packageManager };
    const softwareProfile = {
      repositoryUrl: repo.url,
      vcs: kind,
      branch: checkout.branch ?? null,
      commit: checkout.commitSha ?? null,
      revision: checkout.revision ?? null,
      files: checkout.files,
      bytes: checkout.bytes,
      loc: scan.loc,
      manifests: scan.manifests,
      tests: scan.tests,
      ci: scan.ci,
      description: content.description ?? null,
      descriptionSource: content.descriptionSource ?? null,
      readmeTitle: content.readmeTitle ?? null,
      readmeExcerpt: content.readmeExcerpt ?? null,
      modules: content.modules ?? [],
      scripts: content.scripts ?? null,
      docs: content.docs ?? [],
      docker: content.docker === true,
      license: content.license === true,
      envExample: content.envExample === true,
      scannerVersion: "autopilot-1",
      scannedAt: new Date().toISOString(),
    };
    // 描述只在为空时回填：人工编辑过的描述不被下次检出覆盖
    await this.pool.query(
      `UPDATE biz.project
       SET project_type = 'software',
           tech_stack = $2::jsonb,
           software_profile = $3::jsonb,
           description = CASE WHEN description IS NULL OR btrim(description) = '' THEN $4 ELSE description END,
           stage = CASE WHEN stage IS NULL OR stage = '' THEN 'planning' ELSE stage END
       WHERE id = $1`,
      [projectId, JSON.stringify(techStack), JSON.stringify(softwareProfile), content.description ?? null],
    );
  }

  /**
   * 按项目内容生成三份计划：README/清单描述 → 范围与风险；模块目录 → 工作分解与测试焦点；
   * 测试/CI/脚本/Docker → 测试类型与部署运行时。内容缺失时降级为通用基线并记录风险。
   */
  private async generatePlans(projectId: number, repo: RepositoryInput, scan: Row): Promise<Row[]> {
    const content = (scan.content ?? {}) as Row;
    const description = typeof content.description === "string" ? content.description : null;
    const modules = Array.isArray(content.modules) ? (content.modules as Array<{ name: string; files: number; loc: number }>) : [];
    const scripts = (content.scripts ?? null) as Record<string, string> | null;
    const docs = Array.isArray(content.docs) ? (content.docs as string[]) : [];
    const tests = Array.isArray(scan.tests) ? (scan.tests as string[]) : [];
    const ci = Array.isArray(scan.ci) ? (scan.ci as string[]) : [];
    const manifests = Array.isArray(scan.manifests) ? (scan.manifests as string[]) : [];
    const languages = Object.entries((scan.languages ?? {}) as Record<string, number>).sort((a, b) => b[1] - a[1]);
    const loc = Number(scan.loc ?? 0);
    const weeks = clamp(Math.ceil(loc / 3000) + Math.min(6, Math.ceil(modules.length / 3)), 2, 12);
    const hasTests = tests.length > 0;
    const hasCi = ci.length > 0;
    const hasDocker = content.docker === true;
    const hasLicense = content.license === true;
    const hasEnvExample = content.envExample === true;
    const created: Row[] = [];

    const risks: string[] = [];
    if (!hasTests) risks.push("仓库未发现自动化测试：先补测试基线，否则回归依赖人工");
    if (!hasCi) risks.push("仓库未发现 CI：构建与测试需人工执行或后续接入流水线");
    if (!hasLicense) risks.push("仓库未发现 LICENSE：对外发布前需确认许可口径");
    if (hasEnvExample) risks.push("仓库存在 .env.example：部署前需在目标环境补齐真实配置");
    if (modules.length === 0) risks.push("未识别到模块目录：以根目录代码为准，范围需人工复核");
    const codeLanguages = languages.filter(([name]) => CODE_LANGUAGES.has(name));
    if (codeLanguages.length >= 2 && codeLanguages[1][1] * 2 >= codeLanguages[0][1]) {
      risks.push(`多语言并存（${codeLanguages.slice(0, 3).map(([name, n]) => `${name}:${n}`).join(" / ")}）：接口边界需在架构阶段确认`);
    }

    // 1) 开发计划：里程碑 + 基于模块/清单的阶段路线
    const milestonePlan = [
      { key: "freeze", name: "需求与范围冻结", day: 3, deliverables: ["范围清单", "验收标准", "风险清单"] },
      { key: "design", name: "架构与接口设计", day: 3 + Math.ceil(weeks * 0.25) * 7, deliverables: ["架构说明", "接口契约", "数据模型"] },
      { key: "build", name: "开发实现", day: 3 + Math.ceil(weeks * 0.7) * 7, deliverables: modules.slice(0, 5).map((item) => `${item.name} 模块可运行`) },
      { key: "verify", name: "联调与测试", day: 3 + Math.ceil(weeks * 0.9) * 7, deliverables: ["测试报告", "缺陷清零", "回归通过"] },
      { key: "release", name: "发布上线", day: 3 + weeks * 7, deliverables: ["发布单", "回滚预案", "验收记录"] },
    ];
    const existingMilestones = await this.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM biz.project_milestone WHERE project_id = $1",
      [projectId],
    );
    const milestonesReused = (existingMilestones.rows[0]?.n ?? 0) > 0;
    if (!milestonesReused) {
      for (const item of milestonePlan) {
        await this.pool.query(
          `INSERT INTO biz.project_milestone (project_id, name, stage, target_date, status, owner, evidence)
           VALUES ($1,$2,$3,$4,'planned',$5,$6)`,
          [projectId, item.name, "plan", ciDate(item.day), "项目监理", "autopilot-1 自动生成"],
        );
      }
    }
    const phases = milestonePlan.map((item, index) => ({
      key: item.key,
      title: item.name,
      startDate: ciDate(index === 0 ? 0 : milestonePlan[index - 1].day),
      endDate: ciDate(item.day),
      owner: index === 1 ? "架构负责人" : "项目监理",
      status: "planned",
      deliverables: item.deliverables,
    }));
    const moduleWork = modules.slice(0, 10).map((item) => `${item.name}（${item.files} 文件 / 约 ${item.loc} 行）`);
    const workBreakdown = [
      ...(moduleWork.length > 0 ? moduleWork : ["根目录代码梳理"]),
      "接口契约与联调",
      "测试回归",
      "发布与回滚演练",
    ];
    const assumptions = [
      `代码规模约 ${loc} 行、${scan.fileCount} 个文件（扫描上限 ${MAX_FILES}）`,
      hasTests ? `仓库已有 ${tests.length} 个测试目录/文件，可复用测试基线` : "仓库未发现测试，先建测试基线",
      hasCi ? `仓库已有 CI：${ci.slice(0, 3).join("、")}` : "仓库未发现 CI，需接入",
      modules.length > 0 ? `识别到 ${modules.length} 个顶层模块：${modules.slice(0, 5).map((item) => item.name).join("、")}` : "未识别到模块目录",
      docs.length > 0 ? `仓库文档 ${docs.length} 份：${docs.slice(0, 3).join("、")}` : "仓库未发现 docs 文档",
      description === null ? "仓库未抽取到项目描述：以人工填写为准" : `项目描述：${description}`,
    ];
    const devContent = {
      weeks,
      description,
      milestones: milestonePlan.map((item) => ({ name: item.name, targetDate: ciDate(item.day) })),
      phases,
      milestonesReused,
      workBreakdown,
      modules,
      scripts,
      docs,
      assumptions,
      risks,
      generatedFrom: ["README/清单描述", "目录结构", "测试与 CI", "构建脚本"],
    };
    created.push(await this.insertPlan(projectId, "dev", "开发计划（自动生成）", devContent));

    // 2) 测试计划：test_plan + 基线用例 + 基于测试目录/模块的计划文档
    const existingPlan = await this.pool.query<{ id: string }>(
      "SELECT id FROM biz.test_plan WHERE project_id = $1 ORDER BY id LIMIT 1",
      [projectId],
    );
    const testTypes = hasTests ? ["unit", "integration"] : ["api"];
    let planId: string;
    if (existingPlan.rows.length > 0) {
      planId = String(existingPlan.rows[0].id);
    } else {
      const plan = await this.pool.query(
        `INSERT INTO biz.test_plan (project_id, version, scope, test_types, entry_criteria, exit_criteria, owner, status)
         VALUES ($1,'0.1.0','自动生成基线',$2::jsonb,$3,$4,'项目监理','draft') RETURNING id`,
        [projectId, JSON.stringify(testTypes), hasTests ? "构建与静态检查通过；测试环境可用" : "构建通过；测试基线建立后进入", "P0/P1 全通过且无阻塞缺陷"],
      );
      planId = String((plan.rows[0] as Row).id);
    }
    const existingCases = await this.pool.query<{ case_code: string }>("SELECT case_code FROM biz.test_case WHERE project_id = $1", [projectId]);
    const knownCases = new Set(existingCases.rows.map((row) => row.case_code));
    const cases = [
      { code: "TC-AUTO-001", title: "构建冒烟", steps: ["检出代码", "安装依赖", "构建"] },
      { code: "TC-AUTO-002", title: "自动化测试", steps: ["运行仓库既有测试", "记录通过率"] },
      { code: "TC-AUTO-003", title: "部署验证", steps: ["部署到测试环境", "健康检查", "核心接口冒烟"] },
    ];
    for (const item of cases) {
      if (knownCases.has(item.code)) continue;
      await this.pool.query(
        `INSERT INTO biz.test_case (project_id, plan_id, case_code, title, preconditions, steps, expected, priority, kind, version, status)
         VALUES ($1,$2,$3,$4,'仓库已检出',$5::jsonb,$6,'P1','auto','0.1.0','draft')`,
        [projectId, planId, item.code, item.title, JSON.stringify(item.steps), "全部通过"],
      );
      knownCases.add(item.code);
    }
    const caseDetails = [
      { code: "TC-AUTO-001", title: "构建冒烟", priority: "P1", kind: "auto", focus: scripts?.build !== undefined ? `npm run build（${scripts.build}）` : manifests.includes("pom.xml") ? "mvn -q -DskipTests package" : "仓库构建命令" },
      { code: "TC-AUTO-002", title: "自动化测试", priority: "P1", kind: "auto", focus: hasTests ? tests.slice(0, 3).join("、") : "仓库未发现自动化测试，先补测试基线" },
      { code: "TC-AUTO-003", title: "部署验证", priority: "P1", kind: "auto", focus: "测试环境发布后健康检查 + 核心接口冒烟" },
    ];
    const suggestedCases = modules.slice(0, 5).map((item, index) => ({
      code: `TC-MOD-${String(index + 1).padStart(3, "0")}`,
      title: `${item.name} 模块冒烟`,
      priority: "P2",
      focus: item.name,
      fileCount: item.files,
      loc: item.loc,
    }));
    const testContent = {
      planId,
      cases: cases.map((item) => item.code),
      caseDetails,
      suggestedCases,
      testTypes,
      testFiles: tests.slice(0, 50),
      ci,
      focusAreas: modules.length > 0 ? modules.slice(0, 5).map((item) => item.name) : ["根目录"],
      entryCriteria: hasTests ? "构建与静态检查通过；测试环境可用" : "构建通过；测试基线建立后进入",
      exitCriteria: "P0/P1 全通过且无阻塞缺陷",
      docs: docs.slice(0, 10),
      risks: hasTests ? [] : ["仓库未发现自动化测试"],
    };
    created.push(await this.insertPlan(projectId, "test", "测试计划（自动生成）", testContent));

    // 3) 部署计划：优先复用公司默认测试服务器，运行时/制品按仓库内容生成，生产目标留给老板裁决
    const server = await this.pool.query<{ id: string; name: string; endpoint: string; default_account: string | null; credential_ref: string | null }>(
      `SELECT id, name, endpoint, default_account, credential_ref
       FROM ref.shared_resource WHERE kind = 'test_server' AND is_default AND status = 'active' ORDER BY id LIMIT 1`,
    );
    const existingEnv = await this.pool.query<{ id: string }>(
      "SELECT id FROM ref.deploy_environment WHERE project_id = $1 AND env_type = 'test' ORDER BY id LIMIT 1",
      [projectId],
    );
    let environmentId: string | null = existingEnv.rows.length > 0 ? String(existingEnv.rows[0].id) : null;
    if (environmentId === null && server.rows.length > 0) {
      const target = server.rows[0];
      const env = await this.pool.query(
        `INSERT INTO ref.deploy_environment (project_id, env_type, name, host, port, ssh_user, auth_ref, approval_policy, status)
         VALUES ($1,'test','测试环境（自动）',$2,22,$3,$4,'manual','active') RETURNING id`,
        [projectId, target.endpoint, target.default_account ?? "canetwork", target.credential_ref],
      );
      environmentId = String((env.rows[0] as Row).id);
    }
    const deployContent = {
      environmentId,
      environmentSource: server.rows.length > 0 ? server.rows[0].name : null,
      runtime: {
        docker: hasDocker ? (manifests.includes("Dockerfile") ? "Dockerfile" : "docker-compose") : null,
        ci,
        scripts,
      },
      targets: [
        { name: "test", strategy: hasDocker ? "docker" : "ssh", approval: "manual" },
        { name: "prod", strategy: hasDocker ? "docker" : "ssh", approval: "manual", status: "waiting-for-decision" },
      ],
      steps: [
        hasDocker ? "构建镜像并打版本标签" : "检出并构建制品",
        "部署到测试环境",
        "执行冒烟测试",
        "老板确认后发布生产",
        "失败回滚上一版本",
      ],
      rollback: "保留上一版本制品与配置快照；失败回滚并记录发布单",
      artifacts: scripts?.build !== undefined ? [`npm run build 产物（${scripts.build}）`] : hasDocker ? ["Docker 镜像"] : ["构建产物（以仓库构建脚本为准）"],
      secrets: "凭据仅引用 env:/ssh-agent:，不在计划中落地明文",
      assumptions: [
        hasDocker ? "仓库自带 Docker 配置，可构建镜像" : "仓库未发现 Docker 配置，按 SSH 方式部署",
        hasCi ? "复用仓库 CI 产出" : "部署脚本需人工或后续接入",
        hasEnvExample ? "目标环境需补齐 .env 配置" : "无环境样例，配置以部署环境登记为准",
      ],
      description,
    };
    created.push(await this.insertPlan(projectId, "deploy", "部署计划（自动生成）", deployContent));
    return created;
  }

  private async insertPlan(projectId: number, kind: string, title: string, content: Row): Promise<Row> {
    // 重复执行时递增版本（UNIQUE(project_id, plan_kind, version)），保留历史计划
    const next = await this.pool.query<{ version: number }>(
      "SELECT coalesce(max(version), 0) + 1 AS version FROM stat.project_plan WHERE project_id = $1 AND plan_kind = $2",
      [projectId, kind],
    );
    const version = Number(next.rows[0]?.version ?? 1);
    const result = await this.pool.query(
      `INSERT INTO stat.project_plan (project_id, plan_kind, version, title, content, status)
       VALUES ($1,$2,$3,$4,$5::jsonb,'draft') RETURNING id, plan_kind, version, title, status`,
      [projectId, kind, version, title, JSON.stringify(content)],
    );
    return result.rows[0] as Row;
  }

  // ---------------------------------------------------------------- 裁决队列

  private async createDecisions(projectId: number, repo: RepositoryInput, scan: Row, extra: Row = {}): Promise<Row[]> {
    const findings: Array<{ topic: string; question: string; riskLevel: string; options: Array<{ label: string; impact: string }>; payload?: Row }> = [];
    const manifests = scan.manifests as string[];
    const hasLicense = manifests.some((item) => item === "LICENSE" || item === "LICENSE.md");
    const hasTests = (scan.tests as string[]).length > 0;
    const hasCi = (scan.ci as string[]).length > 0;
    const languages = Object.entries(scan.languages as Record<string, number>).sort((a, b) => b[1] - a[1]);
    const hasManifest = manifests.some((item) => !["README.md", "LICENSE", "LICENSE.md"].includes(item));

    if (!hasLicense) findings.push({ topic: "license", riskLevel: "medium", question: "仓库未发现 LICENSE：该项目按开源还是商用口径管理？", options: [{ label: "商用专有", impact: "对外发布与外包协作需法务口径" }, { label: "开源许可", impact: "需确认许可类型与传染性" }] });
    if (!hasTests) findings.push({ topic: "test_baseline", riskLevel: "medium", question: "仓库未发现自动化测试：先补测试基线还是按手工验收推进？", options: [{ label: "先补测试基线", impact: "开发计划前置 1 周" }, { label: "手工验收先行", impact: "验收风险由老板承担" }] });
    if (!hasCi) findings.push({ topic: "ci", riskLevel: "low", question: "仓库未发现 CI 配置：是否接入自动构建与测试流水线？", options: [{ label: "接入 CI", impact: "增加流水线维护成本" }, { label: "暂不接入", impact: "回归依赖人工执行" }] });
    if (!hasManifest) findings.push({ topic: "stack_missing", riskLevel: "high", question: "仓库未识别到包管理/构建清单：技术栈口径需要老板确认。", options: [{ label: "人工指定技术栈", impact: "需补一份架构说明" }, { label: "暂缓生成计划", impact: "项目保持 draft" }] });
    if (languages.length >= 3 && languages[1][1] * 4 >= languages[0][1]) {
      findings.push({ topic: "stack_ambiguous", riskLevel: "low", question: `仓库主语言不唯一（${languages.slice(0, 3).map(([name, n]) => `${name}:${n}`).join(" / ")}）：以哪条技术栈为主线？`, options: [{ label: languages[0][0], impact: "主语言优先" }, { label: languages[1][0], impact: "按团队熟悉度调整" }] });
    }
    const prod = await this.pool.query("SELECT 1 FROM ref.shared_resource WHERE kind = 'public_server' AND status = 'active' LIMIT 1");
    if (prod.rows.length === 0) findings.push({ topic: "deploy_target", riskLevel: "high", question: "尚未登记可用的公网/生产服务器：生产部署目标待老板裁决。", options: [{ label: "登记生产服务器", impact: "补齐 ref.shared_resource 后方可发布" }, { label: "先只上测试环境", impact: "发布延后" }] });

    const scaffold = (extra.scaffold ?? undefined) as Row | undefined;
    const pipeline = (extra.pipeline ?? undefined) as Row | undefined;
    const deploy = (extra.deploy ?? undefined) as Row | undefined;
    if (scaffold !== undefined && scaffold.status === "committed") {
      findings.push({ topic: "scaffold_review", riskLevel: "low", question: "自动驾驶已生成本地分支骨架，是否合并为项目基线？", options: [{ label: "合并骨架", impact: "补全目录与冒烟用例" }, { label: "丢弃骨架", impact: "保持仓库原样" }] });
    }
    if (pipeline !== undefined && pipeline.status === "failed") {
      findings.push({ topic: "pipeline_failed", riskLevel: "high", question: "自动测试流水线未通过：先修代码还是调整流水线？", options: [{ label: "修复后重跑", impact: "阻塞发布" }, { label: "调整为人工验收", impact: "风险由老板承担" }] });
    }
    if (deploy !== undefined && deploy.status === "pending") {
      findings.push({ topic: "deploy_executor", riskLevel: "high", question: "测试环境发布未配置执行命令：如何自动发布？", options: [{ label: "内置执行器（推荐）：rsync 制品到测试服务器，仓库含 opc-deploy.sh 时自动执行", impact: "下一轮自动推进即自动发布，无需配置" }, { label: "配置 OPC_TEST_DEPLOY_CMD", impact: "后续自动发布测试环境" }, { label: "人工发布", impact: "自动化止步于发布单" }] });
    }
    if (deploy !== undefined && deploy.status === "failed") {
      findings.push({ topic: "deploy_failed", riskLevel: "high", question: "测试环境发布失败：回滚还是修复后重发？", options: [{ label: "修复后重发", impact: "保留发布单记录" }, { label: "回滚上一版本", impact: "按部署计划回滚" }] });
    }
    const existingDecisions = await this.pool.query<{ topic: string }>(
      "SELECT topic FROM stat.project_decision WHERE project_id = $1",
      [projectId],
    );
    const askedTopics = new Set(existingDecisions.rows.map((row) => row.topic));
    const created: Row[] = [];
    for (const item of findings) {
      if (askedTopics.has(item.topic)) continue;
      askedTopics.add(item.topic);
      const result = await this.pool.query(
        `INSERT INTO stat.project_decision (project_id, topic, question, options, risk_level, status, payload)
         VALUES ($1,$2,$3,$4::jsonb,$5,'pending',$6::jsonb) RETURNING id, topic, question, risk_level, status`,
        [projectId, item.topic, item.question, JSON.stringify(item.options), item.riskLevel, JSON.stringify({ repository: repo.url, scan: { manifests, hasTests, hasCi } })],
      );
      const decisionRow = result.rows[0] as Row;
      created.push(decisionRow);
      if (this.wechat !== undefined) await this.wechat.enqueueDecision(projectId, decisionRow).catch(() => undefined);
    }
    if (created.length > 0) await this.record("project.autopilot.decisions", projectId, { count: created.length, topics: created.map((item) => item.topic) });
    return created;
  }

  // ---------------------------------------------------------------- 代码骨架

  private async scaffoldTemplates(scan: Row): Promise<Array<{ path: string; content: string }>> {
    const manifests = scan.manifests as string[];
    const node = manifests.includes("package.json");
    const python = manifests.includes("pyproject.toml") || manifests.includes("requirements.txt");
    if (node) {
      return [
        { path: "src/index.js", content: "// 由 OPC 自动驾驶生成的骨架入口\nfunction main() {\n  console.log(\"hello from opc scaffold\");\n}\n\nmain();\n" },
        { path: "test/smoke.test.js", content: "import assert from 'node:assert';\nimport test from 'node:test';\n\ntest('smoke', () => { assert.ok(true); });\n" },
        { path: ".gitignore", content: "node_modules/\ndist/\ncoverage/\n.env\n" },
        { path: "Dockerfile", content: "FROM node:24-alpine\nWORKDIR /app\nCOPY . .\nCMD [\"node\", \"src/index.js\"]\n" },
      ];
    }
    if (python) {
      return [
        { path: "src/main.py", content: "def main() -> None:\n    print(\"hello from opc scaffold\")\n\n\nif __name__ == \"__main__\":\n    main()\n" },
        { path: "tests/test_smoke.py", content: "def test_smoke() -> None:\n    assert True\n" },
        { path: ".gitignore", content: "__pycache__/\n.venv/\n.env\n" },
      ];
    }
    return [];
  }

  /** 只在缺失时补骨架；Git 生成后提交到本地分支（不推送远端），SVN 只落工作副本不提交（不写远端）。 */
  private async generateScaffold(projectId: number, checkoutId: number, dir: string, scan: Row, kind: VcsKind): Promise<Row> {
    const templates = await this.scaffoldTemplates(scan);
    const created: string[] = [];
    const skipped: string[] = [];
    for (const item of templates) {
      const full = join(dir, item.path);
      const exists = await fsStat(full).then(() => true).catch(() => false);
      if (exists) {
        skipped.push(item.path);
        continue;
      }
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, item.content);
      created.push(item.path);
    }
    let status = created.length === 0 ? "skipped" : "generated";
    let branch: string | null = null;
    let error: string | null = null;
    if (created.length > 0 && kind === "svn") {
      // SVN 没有本地分支提交语义：骨架只落工作副本，提交/合入由人工走公司 SVN 流程，故不产生 scaffold_review 裁决
      status = "generated";
    } else if (created.length > 0) {
      branch = `opc/autopilot-${Date.now()}`;
      try {
        await exec("git", ["-C", dir, "checkout", "-q", "-b", branch]);
        await exec("git", ["-C", dir, "add", ...created]);
        await exec("git", ["-C", dir, "-c", "user.name=opc-autopilot", "-c", "user.email=autopilot@opc.local", "commit", "-q", "-m", "chore(autopilot): 生成代码骨架"]);
        status = "committed";
      } catch (err) {
        error = (err instanceof Error ? err.message : String(err)).split("\n")[0].slice(0, 300);
      }
    }
    const row = await this.pool.query(
      `INSERT INTO stat.project_scaffold (project_id, checkout_id, branch, files, status, error)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6) RETURNING id, branch, files, status, error`,
      [projectId, checkoutId, branch, JSON.stringify({ created, skipped, vcs: kind }), status, error],
    );
    await this.record("project.autopilot.scaffold", projectId, { created, skipped, status, branch, vcs: kind });
    return { id: String((row.rows[0] as Row).id), branch, files: { created, skipped }, status, error };
  }

  // ---------------------------------------------------------------- 测试流水线

  private async pipelineSteps(scan: Row, dir: string): Promise<Array<{ stage: string; command: string; args: string[] }>> {
    const manifests = scan.manifests as string[];
    const steps: Array<{ stage: string; command: string; args: string[] }> = [];
    if (manifests.includes("package.json")) {
      const raw = await readFile(join(dir, "package.json"), "utf8").catch(() => "");
      try {
        const pkg = JSON.parse(raw) as { scripts?: Record<string, string> };
        const scripts = pkg.scripts ?? {};
        if (scripts.lint !== undefined) steps.push({ stage: "lint", command: "npm", args: ["run", "lint", "--silent"] });
        if (scripts.build !== undefined) steps.push({ stage: "build", command: "npm", args: ["run", "build", "--silent"] });
        if (scripts.test !== undefined) steps.push({ stage: "test", command: "npm", args: ["test", "--silent"] });
      } catch { /* 清单损坏时跳过 node 步骤 */ }
    }
    if (manifests.includes("go.mod")) steps.push({ stage: "test", command: "go", args: ["test", "./..."] });
    if (manifests.includes("pyproject.toml") || manifests.includes("requirements.txt")) steps.push({ stage: "test", command: "python3", args: ["-m", "pytest", "-q"] });
    return steps.slice(0, 3);
  }

  private async runPipelineStep(projectId: number, checkoutId: number, dir: string, step: { stage: string; command: string; args: string[] }): Promise<Row> {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env.HOME ?? dir,
      LANG: "C.UTF-8",
      CI: "1",
    };
    const started = Date.now();
    const commandText = `${step.command} ${step.args.join(" ")}`;
    try {
      const out = await exec(step.command, step.args, { cwd: dir, timeout: 300_000, maxBuffer: 4 * 1024 * 1024, env });
      const row = await this.pool.query(
        `INSERT INTO stat.project_pipeline_run (project_id, checkout_id, stage, command, exit_code, status, log_tail, duration_ms)
         VALUES ($1,$2,$3,$4,0,'ok',$5,$6) RETURNING id, stage, command, status, exit_code`,
        [projectId, checkoutId, step.stage, commandText, `${out.stdout}\n${out.stderr}`.trim().slice(-2000), Date.now() - started],
      );
      return row.rows[0] as Row;
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr ?? "";
      const stdout = (err as { stdout?: string }).stdout ?? "";
      const detail = ((err instanceof Error ? err.message : String(err)) + "\n" + stdout + "\n" + stderr).slice(-2000);
      const row = await this.pool.query(
        `INSERT INTO stat.project_pipeline_run (project_id, checkout_id, stage, command, exit_code, status, log_tail, duration_ms)
         VALUES ($1,$2,$3,$4,$5,'failed',$6,$7) RETURNING id, stage, command, status, exit_code`,
        [projectId, checkoutId, step.stage, commandText, typeof (err as { code?: number }).code === "number" ? (err as { code?: number }).code : null, detail, Date.now() - started],
      );
      return row.rows[0] as Row;
    }
  }

  private async runPipeline(projectId: number, checkoutId: number, dir: string, scan: Row, options: Row): Promise<Row> {
    const runs: Row[] = [];
    const steps = await this.pipelineSteps(scan, dir);
    if (steps.length === 0) {
      const row = await this.pool.query(
        `INSERT INTO stat.project_pipeline_run (project_id, checkout_id, stage, command, status, log_tail)
         VALUES ($1,$2,'other','（无可用测试/构建脚本）','skipped','未识别到可执行的构建或测试脚本') RETURNING id, stage, command, status`,
        [projectId, checkoutId],
      );
      await this.record("project.autopilot.pipeline", projectId, { status: "skipped" });
      return { status: "skipped", runs: [row.rows[0]] };
    }
    if (options.install === true && (scan.manifests as string[]).includes("package.json")) {
      runs.push(await this.runPipelineStep(projectId, checkoutId, dir, { stage: "install", command: "npm", args: ["install", "--ignore-scripts", "--no-audit", "--no-fund"] }));
    }
    for (const step of steps) runs.push(await this.runPipelineStep(projectId, checkoutId, dir, step));
    const status = runs.some((run) => run.status === "failed" || run.status === "pending") ? "failed" : "ok";
    await this.record("project.autopilot.pipeline", projectId, { status, runs: runs.map((run) => ({ stage: run.stage, status: run.status })) });
    return { status, runs };
  }

  // ---------------------------------------------------------------- 发布测试环境

  private deployEnv(): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      LANG: "C.UTF-8",
    };
  }

  /**
   * 发布执行方式：显式命令 > 老板裁决（内置执行器/人工/等 OPC_TEST_DEPLOY_CMD）> 未裁决则挂起转裁决。
   * 内置执行器 = rsync 工作副本到目标机 + 执行仓库内 opc-deploy.sh（若有），无需额外配置。
   */
  private async resolveDeployExecutor(projectId: number, input: Row): Promise<{ kind: "command" | "builtin" | "manual" | "await-cmd" | "undecided"; command?: string }> {
    const command = typeof input.command === "string" && input.command.trim() !== "" ? input.command.trim() : (process.env.OPC_TEST_DEPLOY_CMD?.trim() || null);
    if (command !== null) return { kind: "command", command };
    const decided = await this.pool.query<{ decision: string | null }>(
      "SELECT decision FROM stat.project_decision WHERE project_id = $1 AND topic = 'deploy_executor' AND status = 'decided' ORDER BY id DESC LIMIT 1",
      [projectId],
    );
    const text = String(decided.rows[0]?.decision ?? "");
    if (text === "") return { kind: "undecided" };
    if (/内置执行器/.test(text)) return { kind: "builtin" };
    if (/人工/.test(text)) return { kind: "manual" };
    if (/OPC_TEST_DEPLOY_CMD/.test(text)) return { kind: "await-cmd" };
    // 历史裁决文本无法识别时按内置执行器处理（旧选项「放宽限制后重试」的语义即继续自动推进）
    return { kind: "builtin" };
  }

  /** 目标机是否本机：本机直接 rsync 本地路径，跳过 SSH。 */
  private isLocalHost(host: string): boolean {
    if (/^(127\.0\.0\.1|localhost|::1)$/.test(host)) return true;
    const names = new Set<string>([hostname().toLowerCase()]);
    for (const list of Object.values(networkInterfaces())) {
      for (const item of list ?? []) if (item.family === "IPv4") names.add(item.address);
    }
    return names.has(host.toLowerCase());
  }

  /**
   * 内置发布执行器：把工作副本 rsync 到目标机 ~/opc-deploy/project-<id>/v-<version>/，
   * 仓库内如有 opc-deploy.sh 则执行（注入 OPC_DEPLOY_DIR / OPC_DEPLOY_VERSION）。
   * 远程主机走 SSH：口令取 env: 引用或 OPC_DEFAULT_SSH_PASSWORD，经 askpass 传入，不出现在 argv/日志。
   */
  private async deployViaBuiltin(projectId: number, envRow: Row, dir: string | null, version: string): Promise<{ status: "ok" | "failed" | "pending"; exitCode: number | null; log: string }> {
    if (dir === null) return { status: "pending", exitCode: null, log: "内置执行器：没有可用工作副本（检出缺失或已被清理），请重新执行一次自动驾驶后再发布" };
    const host = String(envRow.host ?? "");
    const user = String(envRow.ssh_user ?? "canetwork");
    const port = Number(envRow.port ?? 22);
    const rel = `opc-deploy/project-${projectId}/v-${version.replace(/[^A-Za-z0-9._-]/g, "_")}`;
    const local = this.isLocalHost(host);
    if (!local && host === "") return { status: "pending", exitCode: null, log: "内置执行器：测试环境未登记主机地址，请在公司基础资源补齐" };
    const log: string[] = [];
    let askpass: string | null = null;
    try {
      const env: NodeJS.ProcessEnv = this.deployEnv();
      let target: string;
      if (local) {
        // OPC_DEPLOY_ROOT：测试/特殊环境覆盖发布根目录（默认用户主目录）
        target = join(process.env.OPC_DEPLOY_ROOT?.trim() || homedir(), rel);
        await mkdir(target, { recursive: true });
        await exec("rsync", ["-a", "--delete", "--exclude", ".git", "--exclude", ".svn", "--exclude", "node_modules", `${dir}/`, `${target}/`], { timeout: 300_000, maxBuffer: 4 * 1024 * 1024 });
        log.push(`[sync] 本机 rsync → ${target}`);
      } else {
        // 相对路径：ssh 登录后 cwd 即用户主目录；'~/x' 在远端 shell 里不会被展开（会建出字面 ~ 目录）
        target = `opc-deploy/project-${projectId}/v-${version.replace(/[^A-Za-z0-9._-]/g, "_")}`;
        const authRef = envRow.auth_ref === null || envRow.auth_ref === undefined ? null : String(envRow.auth_ref);
        let password: string | null = null;
        if (authRef !== null && authRef.startsWith("env:")) password = process.env[authRef.slice("env:".length)] ?? null;
        else password = process.env.OPC_DEFAULT_SSH_PASSWORD?.trim() || null;
        const sshCommon = ["-p", String(port), "-o", "StrictHostKeyChecking=accept-new", "-o", "NumberOfPasswordPrompts=1"];
        if (password !== null) {
          askpass = join(tmpdir(), `opc-sshpass-${Date.now()}-${Math.random().toString(36).slice(2)}.sh`);
          await writeFile(askpass, '#!/bin/sh\nprintf "%s\\n" "$OPC_SSH_PASSWORD"\n', { mode: 0o700 });
          env.SSH_ASKPASS = askpass;
          env.SSH_ASKPASS_REQUIRE = "force";
          env.OPC_SSH_PASSWORD = password;
        } else {
          env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK ?? "";
        }
        await exec("ssh", [...sshCommon, `${user}@${host}`, `mkdir -p '${target}'`], { env, timeout: 60_000 });
        await exec("rsync", ["-a", "--delete", "--exclude", ".git", "--exclude", ".svn", "--exclude", "node_modules", "-e", `ssh -p ${port} -o StrictHostKeyChecking=accept-new`, `${dir}/`, `${user}@${host}:${target}/`], { env, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 });
        log.push(`[sync] rsync → ${user}@${host}:${target}`);
      }
      const scriptPath = join(dir, "opc-deploy.sh");
      let hasScript = false;
      try { await fsStat(scriptPath); hasScript = true; } catch { hasScript = false; }
      if (!hasScript) {
        log.push("[script] 仓库无 opc-deploy.sh：仅同步制品（如需构建/重启请在仓库添加 opc-deploy.sh）");
        return { status: "ok", exitCode: 0, log: log.join("\n").slice(-2000) };
      }
      if (local) {
        const out = await exec("bash", [join(target, "opc-deploy.sh")], {
          cwd: target, timeout: 300_000, maxBuffer: 4 * 1024 * 1024,
          env: { ...this.deployEnv(), OPC_DEPLOY_DIR: target, OPC_DEPLOY_VERSION: version },
        });
        log.push(`[script] opc-deploy.sh 完成\n${out.stdout}\n${out.stderr}`.slice(-1800));
        return { status: "ok", exitCode: 0, log: log.join("\n").slice(-2000) };
      }
      const out = await exec("ssh", [...this.sshCommonFor(envRow), `${user}@${host}`, `cd ${target} && OPC_DEPLOY_DIR=${target} OPC_DEPLOY_VERSION='${version}' bash opc-deploy.sh`], { env, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 });
      log.push(`[script] opc-deploy.sh 完成\n${out.stdout}\n${out.stderr}`.slice(-1800));
      return { status: "ok", exitCode: 0, log: log.join("\n").slice(-2000) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { status: "failed", exitCode: typeof (error as { code?: number }).code === "number" ? (error as { code: number }).code : null, log: `${log.join("\n")}\n[error] ${message.split("\n").slice(-3).join(" ")}`.slice(-2000) };
    } finally {
      if (askpass !== null) await rm(askpass, { force: true });
    }
  }

  /** 远程脚本执行用的 ssh 公共参数（与 deployViaBuiltin 内一致，口令仍走 askpass 环境）。 */
  private sshCommonFor(envRow: Row): string[] {
    return ["-p", String(Number(envRow.port ?? 22)), "-o", "StrictHostKeyChecking=accept-new", "-o", "NumberOfPasswordPrompts=1"];
  }

  async deployTestEnvironment(projectId: number, input: Row = {}): Promise<Row> {
    await this.assertProject(projectId);
    const env = await this.pool.query<Row>(
      "SELECT id, name, host, port, ssh_user, auth_ref FROM ref.deploy_environment WHERE project_id = $1 AND env_type = 'test' ORDER BY id DESC LIMIT 1",
      [projectId],
    );
    if (env.rows.length === 0) throw new OpcError(ERR.AUTO_INVALID, "项目还没有测试环境：先执行自动驾驶生成部署计划", 400);
    const envRow = env.rows[0];
    const envId = envRow.id;
    const checkout = await this.pool.query<{ commit_sha: string | null; revision: string | null; workspace_path: string | null }>(
      "SELECT commit_sha, revision, workspace_path FROM ref.project_checkout WHERE project_id = $1 AND status = 'ok' ORDER BY id DESC LIMIT 1",
      [projectId],
    );
    // 发布版本号：Git 取 commit SHA 前 12 位，SVN 取修订号；都缺失时兜底 0
    const version = typeof input.version === "string" ? input.version : String(checkout.rows[0]?.commit_sha ?? checkout.rows[0]?.revision ?? "0").slice(0, 12);
    const release = await this.pool.query(
      `INSERT INTO biz.release_order (project_id, environment_id, version, change_note, rollback_version, requested_by, approved_by, status)
       VALUES ($1,$2,$3,'autopilot 自动发布到测试环境','previous','autopilot:test','autopilot:test','approved') RETURNING id`,
      [projectId, Number(envId), version],
    );
    const releaseId = Number((release.rows[0] as Row).id);
    const executor = await this.resolveDeployExecutor(projectId, input);
    const healthUrl = typeof input.healthUrl === "string" && input.healthUrl.trim() !== "" ? input.healthUrl : (process.env.OPC_TEST_DEPLOY_HEALTH_URL?.trim() || null);
    const started = new Date();
    let exitCode: number | null = null;
    let status = "pending";
    let log = "";
    let executed = false;
    if (executor.kind === "command") {
      executed = true;
      try {
        const out = await exec("bash", ["-c", executor.command as string], { cwd: this.workspaceRoot(), timeout: 300_000, maxBuffer: 4 * 1024 * 1024, env: this.deployEnv() });
        status = "ok";
        exitCode = 0;
        log = `${out.stdout}\n${out.stderr}`.trim().slice(-2000);
      } catch (err) {
        status = "failed";
        const code = (err as { code?: number }).code;
        exitCode = typeof code === "number" ? code : null;
        log = (err instanceof Error ? err.message : String(err)).slice(-2000);
      }
    } else if (executor.kind === "builtin") {
      executed = true;
      const result = await this.deployViaBuiltin(projectId, envRow, checkout.rows[0]?.workspace_path ?? null, version);
      status = result.status;
      exitCode = result.exitCode;
      log = result.log;
    } else if (executor.kind === "await-cmd") {
      log = "等待 OPC_TEST_DEPLOY_CMD：已按裁决选择自定义发布命令，在服务环境配置后下一轮自动推进即执行";
    } else if (executor.kind === "undecided") {
      log = "未配置部署命令（OPC_TEST_DEPLOY_CMD 或 command），已转裁决等待执行方式";
    } else {
      log = "已按裁决选择人工发布：自动化止步于发布单";
    }
    if (executed && status === "ok" && healthUrl !== null) {
      try {
        const response = await fetch(healthUrl, { signal: AbortSignal.timeout(10_000) });
        if (!response.ok) status = "failed";
        log = `${log}\n[health] ${healthUrl} -> ${response.status}`.slice(-2000);
      } catch (err) {
        status = "failed";
        log = `${log}\n[health] ${healthUrl} 不可达：${err instanceof Error ? err.message : String(err)}`.slice(-2000);
      }
    }
    if (executed) {
      await this.pool.query(
        "UPDATE biz.release_order SET executed_at = now(), health_check = $2::jsonb WHERE id = $1",
        [releaseId, JSON.stringify({ status, healthUrl })],
      );
    }
    const row = await this.pool.query(
      `INSERT INTO stat.project_deploy_run (project_id, release_id, environment_id, command, health_url, exit_code, status, log_tail, started_at, ended_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, status, exit_code, release_id, command, health_url`,
      [projectId, releaseId, Number(envId), executor.kind === "command" ? (executor.command as string) : `builtin:${executor.kind}`, healthUrl, exitCode, status, log, started, new Date()],
    );
    await this.record("project.autopilot.deploy-test", projectId, { releaseId, environmentId: envId, status, exitCode });
    return { id: String((row.rows[0] as Row).id), releaseId, environmentId: envId, status, exitCode, healthUrl, logTail: log.slice(-500) };
  }

  // ---------------------------------------------------------------- 执行记录（当前执行 / 历史）

  /** 每次 bootstrap 追加一行执行记录；同项目已有 running 行时拒绝并发执行（409）。 */
  private async startRun(projectId: number, trigger: string): Promise<number> {
    const startedAt = new Date().toISOString();
    const steps: AutopilotStep[] = AUTOPILOT_STAGES.map((item) => ({
      stage: item.key,
      label: item.label,
      status: "pending",
      startedAt: null,
      endedAt: null,
      durationMs: null,
      detail: null,
    }));
    steps[0].status = "running";
    steps[0].startedAt = startedAt;
    return this.startRunWithSteps(projectId, trigger, steps, "register", "登记版本库");
  }

  /** 以自定义阶段列表起一次运行（bootstrap 10 阶段 / 计划推进 5 任务共用同一套生命周期与并发保护）。 */
  private async startRunWithSteps(projectId: number, trigger: string, steps: AutopilotStep[], stage: string, stageLabel: string): Promise<number> {
    // 进程重启/任务中断会留下 running 悬挂记录：bootstrap 超过 30 分钟视为中断；计划推进跨 tick，放宽到 6 小时
    const stale = await this.pool.query(
      `UPDATE stat.project_autopilot_run
       SET status = 'failed', error = '执行中断（进程重启或超时）', ended_at = now()
       WHERE project_id = $1 AND status = 'running'
         AND ((trigger <> 'plan' AND started_at < now() - interval '30 minutes')
           OR (trigger = 'plan' AND started_at < now() - interval '6 hours'))
       RETURNING id`,
      [projectId],
    );
    if (stale.rows.length > 0) await this.record("project.autopilot.run.stale", projectId, { ids: stale.rows.map((row) => Number((row as Row).id)) });
    const running = await this.pool.query("SELECT id FROM stat.project_autopilot_run WHERE project_id = $1 AND status = 'running' ORDER BY id DESC LIMIT 1", [projectId]);
    if (running.rows.length > 0) {
      throw new OpcError(ERR.AUTO_INVALID, "该项目已有自动驾驶正在执行，请等它完成后再看结果", 409);
    }
    const inserted = await this.pool.query(
      `INSERT INTO stat.project_autopilot_run (project_id, trigger, status, stage, stage_label, steps)
       VALUES ($1,$2,'running',$3,$4,$5::jsonb) RETURNING id`,
      [projectId, trigger, stage, stageLabel, JSON.stringify(steps)],
    );
    await this.record("project.autopilot.run.start", projectId, { trigger });
    return Number((inserted.rows[0] as Row).id);
  }

  /** 推进到下一阶段：关闭当前 running 步骤，把目标阶段置为 running（页面据此展示「正在执行」）。 */
  private async advanceRun(runId: number, stage: string): Promise<void> {
    const at = new Date().toISOString();
    await this.updateRunSteps(runId, (steps) => {
      for (const step of steps) {
        if (step.status === "running") {
          step.status = "ok";
          step.endedAt = at;
          step.durationMs = durationBetween(step.startedAt, at);
        }
      }
      const target = steps.find((step) => step.stage === stage);
      if (target !== undefined) {
        target.status = "running";
        target.startedAt = at;
        target.endedAt = null;
        target.durationMs = null;
      }
    }, { stage, stageLabel: stageLabelOf(stage) });
  }

  /** 记录跳过的阶段（参数关闭 / 缺少条件），不伪造成功。 */
  private async skipRunStage(runId: number, stage: string, detail: string): Promise<void> {
    const at = new Date().toISOString();
    await this.updateRunSteps(runId, (steps) => {
      for (const step of steps) {
        if (step.status === "running") {
          step.status = "ok";
          step.endedAt = at;
          step.durationMs = durationBetween(step.startedAt, at);
        }
      }
      const target = steps.find((step) => step.stage === stage);
      if (target !== undefined) {
        target.status = "skipped";
        target.detail = detail;
        target.startedAt = at;
        target.endedAt = at;
        target.durationMs = 0;
      }
    });
  }

  /** 收尾：成功时标记 done；失败保留失败阶段并写入错误摘要；未执行阶段记 skipped。 */
  private async finishRun(runId: number, status: "ok" | "failed", result: Row | null, error: string | null, options: { skipPending?: boolean } = {}): Promise<void> {
    const at = new Date().toISOString();
    await this.updateRunSteps(runId, (steps) => {
      for (const step of steps) {
        if (step.status === "running") {
          step.status = status === "ok" ? "ok" : "failed";
          step.endedAt = at;
          step.durationMs = durationBetween(step.startedAt, at);
        } else if (step.status === "pending" && options.skipPending !== false) {
          step.status = "skipped";
          step.endedAt = at;
          step.durationMs = 0;
        }
      }
    }, {
      status,
      stage: status === "ok" ? "done" : undefined,
      stageLabel: status === "ok" ? "完成" : undefined,
      result,
      error,
      endedAt: at,
    });
  }

  private async updateRunSteps(
    runId: number,
    mutate: (steps: AutopilotStep[]) => void,
    extra: { stage?: string; stageLabel?: string; status?: string; result?: unknown; error?: string | null; endedAt?: string | null } = {},
  ): Promise<void> {
    const current = await this.pool.query("SELECT steps FROM stat.project_autopilot_run WHERE id = $1", [runId]);
    if (current.rows.length === 0) return;
    const raw = (current.rows[0] as Row).steps;
    const steps: AutopilotStep[] = Array.isArray(raw) ? (raw as AutopilotStep[]).map((step) => ({ ...step })) : [];
    mutate(steps);
    const sets: string[] = ["steps = $2::jsonb"];
    const params: unknown[] = [runId, JSON.stringify(steps)];
    if (extra.stage !== undefined) { params.push(extra.stage); sets.push(`stage = $${params.length}`); }
    if (extra.stageLabel !== undefined) { params.push(extra.stageLabel); sets.push(`stage_label = $${params.length}`); }
    if (extra.status !== undefined) { params.push(extra.status); sets.push(`status = $${params.length}`); }
    if (extra.result !== undefined) { params.push(JSON.stringify(extra.result)); sets.push(`result = $${params.length}::jsonb`); }
    if (extra.error !== undefined) { params.push(extra.error); sets.push(`error = $${params.length}`); }
    if (extra.endedAt !== undefined) { params.push(extra.endedAt); sets.push(`ended_at = $${params.length}`); }
    await this.pool.query(`UPDATE stat.project_autopilot_run SET ${sets.join(", ")} WHERE id = $1`, params);
  }

  // ---------------------------------------------------------------- 计划自动推进（REQ-PRJ-040）

  private planArtifact(key: string): string {
    return PLAN_ARTIFACT[key] ?? "docs/autopilot/" + key + ".md";
  }

  /** 计划任务的当前状态：交付物存在即完成；等待编码 agent 的任务保持 running。 */
  private async planTaskStates(dir: string, steps: AutopilotStep[]): Promise<Row[]> {
    const tasks: Row[] = [];
    for (const task of PLAN_TASK_STAGES) {
      const artifact = this.planArtifact(task.key);
      const exists = await fileExists(join(dir, artifact));
      const step = steps.find((item) => item.stage === task.key);
      const status = exists
        ? "ok"
        : step === undefined || step.status === "pending" || step.status === "skipped"
          ? "pending"
          : step.status;
      tasks.push({ key: task.key, title: task.label, status, artifact, detail: step?.detail ?? null, data: step?.data ?? null });
    }
    return tasks;
  }

  private async writePlanArtifact(dir: string, key: string, content: string): Promise<string> {
    const rel = this.planArtifact(key);
    const full = join(dir, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
    return rel;
  }

  private async readPlanRun(runId: number): Promise<{ steps: AutopilotStep[]; result: Row | null }> {
    const row = (await this.pool.query("SELECT steps, result FROM stat.project_autopilot_run WHERE id = $1", [runId])).rows[0] as Row | undefined;
    const steps = row !== undefined && Array.isArray(row.steps) ? (row.steps as AutopilotStep[]).map((item) => ({ ...item })) : [];
    return { steps, result: row === undefined ? null : ((row.result ?? null) as Row | null) };
  }

  private async latestScan(projectId: number): Promise<Row | null> {
    const row = (await this.pool.query("SELECT languages, manifests, tests, ci, findings, status FROM stat.project_scan WHERE project_id = $1 ORDER BY id DESC LIMIT 1", [projectId])).rows[0] as Row | undefined;
    return row ?? null;
  }

  private planAgentTimeoutMs(): number {
    const raw = Number(process.env.OPC_AUTOPILOT_AGENT_TIMEOUT_MS ?? "");
    return Number.isFinite(raw) && raw >= 60_000 ? raw : 15 * 60_000;
  }

  private async startPlanRun(projectId: number): Promise<number> {
    const steps: AutopilotStep[] = PLAN_TASK_STAGES.map((task) => ({
      stage: task.key,
      label: task.label,
      status: "pending",
      startedAt: null,
      endedAt: null,
      durationMs: null,
      detail: null,
    }));
    return this.startRunWithSteps(projectId, "plan", steps, "plan", "按计划自动推进");
  }

  private async markPlanStep(runId: number, stage: string, status: AutopilotStep["status"], detail: string | null, data?: Row): Promise<void> {
    const at = new Date().toISOString();
    const label = PLAN_TASK_STAGES.find((item) => item.key === stage)?.label ?? stage;
    await this.updateRunSteps(runId, (steps) => {
      for (const step of steps) {
        if (step.status === "running" && step.stage !== stage) {
          step.status = "ok";
          step.endedAt = at;
          step.durationMs = durationBetween(step.startedAt, at);
        }
      }
      const target = steps.find((step) => step.stage === stage);
      if (target === undefined) return;
      target.status = status;
      target.detail = detail;
      if (status === "running") {
        target.startedAt = target.startedAt ?? at;
        target.endedAt = null;
        target.durationMs = null;
      } else {
        target.startedAt = target.startedAt ?? at;
        target.endedAt = at;
        target.durationMs = durationBetween(target.startedAt, at);
      }
      if (data !== undefined) target.data = data;
    }, { stage, stageLabel: label });
  }

  private async dispatchCodingSafe(projectId: number, dir: string, prompt: string): Promise<{ agentId: string; runId: string } | null> {
    if (this.agents === undefined) return null;
    try {
      const { agentId } = await this.agents.ensureCodingAgent({ projectId, cwd: dir });
      const { runId } = await this.agents.dispatchCoding(agentId, prompt);
      await this.record("project.autopilot.plan.agent", projectId, { agentId, runId });
      return { agentId, runId };
    } catch (error) {
      await this.record("project.autopilot.plan.agent.error", projectId, { error: (error instanceof Error ? error.message : String(error)).slice(0, 300) });
      return null;
    }
  }

  private async codingResultSafe(runId: string): Promise<{ status: string; head: string; artifact: string } | null> {
    if (this.agents === undefined) return null;
    try {
      return await this.agents.codingResult(runId);
    } catch {
      return null;
    }
  }

  private async cancelCodingSafe(runId: string): Promise<void> {
    if (this.agents === undefined) return;
    await this.agents.cancelCoding(runId).catch(() => undefined);
  }

  /** 回收等待中的编码 agent：完成则写交付物，失败/超时则阻塞并转裁决。 */
  private async pollPlanAgent(projectId: number, runId: number, stage: string, dir: string, checkout: Row, planRow: Row, data: Row): Promise<{ status: "waiting" | "ok" | "failed"; blocked?: Row }> {
    const agentRunId = String(data.agentRunId);
    const startedMs = Date.parse(String(data.agentStartedAt ?? ""));
    const started = Number.isFinite(startedMs) ? startedMs : Date.now();
    const outcome = await this.codingResultSafe(agentRunId);
    const status = outcome?.status ?? "failed";
    if (status === "queued" || status === "running") {
      if (Date.now() - started > this.planAgentTimeoutMs()) {
        await this.cancelCodingSafe(agentRunId);
        const steps = (await this.readPlanRun(runId)).steps;
        const blocked = await this.blockPlan(projectId, runId, dir, checkout, planRow, steps, stage, "coding_agent", "编码 agent 超过 " + Math.round(this.planAgentTimeoutMs() / 60_000) + " 分钟未完成，已取消：是否改人工实现或缩小任务范围？");
        return { status: "failed", blocked };
      }
      return { status: "waiting" };
    }
    const artifact = outcome?.artifact ?? "";
    const head = (outcome?.head ?? artifact.split("\n")[0] ?? "").trim();
    // timeout 只说明 run 到时限被取消，不代表交付物不完整：agent 常先写完 result 再被长构建拖住会话
    // （如 mvn 全量构建超过 runTimeoutMs），此时产物是完整的。信产物不信状态：
    // 产物非空且结论不以「未完成：」开头即按完成回收；failed 与缺产物仍判未完成。
    const artifactComplete = outcome !== null && artifact.trim() !== "" && !head.startsWith("未完成：");
    const incomplete = !artifactComplete || status === "failed";
    if (incomplete) {
      const steps = (await this.readPlanRun(runId)).steps;
      const blocked = await this.blockPlan(projectId, runId, dir, checkout, planRow, steps, stage, "coding_agent", "编码 agent 未能完成（" + (head === "" ? status : head).slice(0, 160) + "）：是否改人工实现？");
      return { status: "failed", blocked };
    }
    if (stage === "build") {
      await this.writePlanArtifact(dir, "build", this.buildDoc(planRow, head, artifact));
      await this.markPlanStep(runId, "build", "ok", "编码 agent 已完成：" + head.slice(0, 120));
    } else {
      // 修复成功：清空等待标记，下一轮重新跑流水线确认
      await this.markPlanStep(runId, "verify", "running", "修复 agent 已完成：" + head.slice(0, 120), {});
    }
    return { status: "ok" };
  }

  private async syncPlanMilestones(projectId: number, tasks: Row[], runId: number): Promise<number> {
    for (const task of tasks) {
      const name = PLAN_MILESTONE_NAME[String(task.key)];
      if (name === undefined) continue;
      const status = task.status === "ok" ? "achieved" : task.status === "failed" || task.status === "running" ? "in_progress" : "planned";
      await this.pool.query(
        "UPDATE biz.project_milestone SET status = $3::varchar, actual_date = CASE WHEN $3::varchar = 'achieved' THEN current_date ELSE NULL END, evidence = $4 WHERE project_id = $1 AND name = $2",
        [projectId, name, status, "autopilot plan run #" + runId + " · " + String(task.status)],
      );
    }
    const okCount = tasks.filter((task) => task.status === "ok").length;
    const progress = tasks.length === 0 ? 0 : Math.round((okCount / tasks.length) * 100);
    await this.pool.query("UPDATE biz.project SET progress = $2 WHERE id = $1", [projectId, progress]);
    return progress;
  }

  /** 交付物落到 Git 工作副本后提交到本地（不推远端）；SVN 只留工作副本，不写远端。 */
  private async commitPlanWorkspace(projectId: number, dir: string, checkout: Row): Promise<Row> {
    if (String(checkout.vcs_kind ?? "git") !== "git") return { committed: false, reason: "svn_workcopy" };
    try {
      const inside = await exec("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], { timeout: 15_000 });
      if (String(inside.stdout).trim() !== "true") return { committed: false, reason: "not_git" };
      await exec("git", ["-C", dir, "add", "-A"], { timeout: 30_000 });
      await exec("git", ["-C", dir, "-c", "user.name=opc-autopilot", "-c", "user.email=autopilot@opc.local", "commit", "-q", "-m", "chore(autopilot): 按计划补齐交付物"], { timeout: 60_000 });
      const head = await exec("git", ["-C", dir, "rev-parse", "HEAD"], { timeout: 15_000 });
      const sha = String(head.stdout).trim().slice(0, 40);
      await this.record("project.autopilot.plan.commit", projectId, { sha });
      return { committed: true, sha };
    } catch (error) {
      return { committed: false, reason: (error instanceof Error ? error.message : String(error)).split("\n")[0]?.slice(0, 200) ?? "" };
    }
  }

  private async finishPlan(projectId: number, runId: number, dir: string, checkout: Row, planRow: Row, steps: AutopilotStep[], outcome: { completed: boolean; blockedTopic?: string | null; nextTask?: string | null }, tasksInput?: Row[]): Promise<Row> {
    const tasks = tasksInput ?? (await this.planTaskStates(dir, steps));
    const progress = await this.syncPlanMilestones(projectId, tasks, runId);
    if (outcome.completed) {
      await this.pool.query("UPDATE stat.project_plan SET status = 'active' WHERE id = $1", [planRow.id]);
      const commit = await this.commitPlanWorkspace(projectId, dir, checkout);
      const result: Row = { completed: true, planVersion: Number(planRow.version), tasks, progress, productionPending: true, commit };
      await this.finishRun(runId, "ok", result, null, { skipPending: false });
      await this.record("project.autopilot.plan.completed", projectId, { runId, planVersion: Number(planRow.version), commit });
      return { advanced: 1, projectId, runId, completed: true, progress, tasks, commit };
    }
    const result: Row = { completed: false, blocked: true, blockTopic: outcome.blockedTopic ?? null, nextTask: outcome.nextTask ?? null, planVersion: Number(planRow.version), tasks, progress };
    await this.finishRun(runId, "ok", result, null, { skipPending: false });
    await this.record("project.autopilot.plan.blocked", projectId, { runId, topic: outcome.blockedTopic ?? null, nextTask: outcome.nextTask ?? null });
    return { advanced: 1, projectId, runId, blocked: true, blockTopic: outcome.blockedTopic ?? null, nextTask: outcome.nextTask ?? null, progress, tasks };
  }

  /** 阻塞：转一条裁决（同 topic 去重）并把当前任务标 failed，结束本轮运行。 */
  private async blockPlan(projectId: number, runId: number, dir: string, checkout: Row, planRow: Row, steps: AutopilotStep[], taskKey: string, topic: string, question: string): Promise<Row> {
    const options = topic === "deploy_executor"
      ? [
        { label: "内置执行器（推荐）：rsync 制品到测试服务器，仓库含 opc-deploy.sh 时自动执行", impact: "下一轮自动推进即自动发布，无需配置" },
        { label: "配置 OPC_TEST_DEPLOY_CMD", impact: "在服务环境配置发布命令后下一轮自动执行" },
        { label: "人工发布", impact: "自动化止步于发布单" },
      ]
      : [
        { label: "人工接手", impact: "暂停该项目自动推进，等老板处理" },
        { label: "放宽限制后重试", impact: "下一轮自动推进重新尝试" },
      ];
    await this.recordDecision(projectId, {
      topic,
      question,
      riskLevel: "high",
      options,
    }, { allowRepeat: true });
    await this.markPlanStep(runId, taskKey, "failed", "已阻塞：" + question.slice(0, 160));
    const fresh = await this.readPlanRun(runId);
    const tasks = await this.planTaskStates(dir, fresh.steps);
    return this.finishPlan(projectId, runId, dir, checkout, planRow, fresh.steps, { completed: false, blockedTopic: topic, nextTask: taskKey }, tasks);
  }

  /** 公司基础信息抬头：项目交付物、测试报告、发布记录都带公司主体（与设置页共用同一份档案）。 */
  private async companyDocLine(): Promise<string> {
    try {
      const rows = await this.pool.query("SELECT name, credit_code FROM biz.company_profile ORDER BY id LIMIT 1");
      const row = rows.rows[0] as Row | undefined;
      if (row === undefined || typeof row.name !== "string" || row.name.trim() === "") return "";
      const code = typeof row.credit_code === "string" && row.credit_code.trim() !== "" ? row.credit_code.trim() : "";
      return "- 公司：" + row.name.trim() + (code === "" ? "" : "（统一社会信用代码：" + code + "）");
    } catch {
      return "";
    }
  }

  private scopeDoc(project: Row, planRow: Row, content: Row, company: string): string {
    const description = typeof content.description === "string" && content.description !== "" ? content.description : String(project.description ?? "");
    const breakdown = asStringList(content.workBreakdown);
    const assumptions = asStringList(content.assumptions);
    const risks = asStringList(content.risks);
    return [
      "# 范围与验收（自动驾驶自动生成）",
      "",
      "- 项目：" + String(project.name ?? "项目") + "（#" + String(project.id) + "）",
      company,
      "- 计划版本：v" + String(planRow.version),
      description === "" ? "" : "- 项目描述：" + description,
      typeof content.weeks === "number" ? "- 计划周期：" + String(content.weeks) + " 周" : "",
      "",
      "## 范围",
      ...(breakdown.length > 0 ? breakdown : ["以开发计划与检出内容为准"]).map((item) => "- " + item),
      "",
      "## 验收标准",
      "- 构建与静态检查通过（以仓库既有脚本为准）",
      "- 测试计划口径：P0/P1 全通过且无阻塞缺陷",
      "- 测试环境发布成功并通过健康检查",
      "- 生产发布需老板审批后执行",
      "",
      "## 假设与风险",
      ...(assumptions.length > 0 ? assumptions.map((item) => "- 假设：" + item) : ["- 假设：以检出内容为准"]),
      ...(risks.length > 0 ? risks.map((item) => "- 风险：" + item) : []),
      "",
    ].filter((line) => line !== "").join("\n");
  }

  private architectureDoc(project: Row, planRow: Row, content: Row, scan: Row | null, company: string): string {
    const tech = (project.tech_stack ?? {}) as Row;
    const modules = Array.isArray(content.modules) ? (content.modules as Row[]) : [];
    const scripts = (content.scripts ?? null) as Record<string, string> | null;
    const frameworks = Array.isArray(tech.frameworks) && tech.frameworks.length > 0 ? (tech.frameworks as unknown[]).map(String).join(" / ") : "-";
    return [
      "# 架构说明（自动驾驶自动生成）",
      "",
      "- 项目：" + String(project.name ?? "项目") + "（#" + String(project.id) + "）",
      company,
      "- 计划版本：v" + String(planRow.version),
      "- 主语言：" + String(tech.primaryLanguage ?? "-"),
      "- 框架：" + frameworks,
      "- 构建脚本：" + (scripts === null || Object.keys(scripts).length === 0 ? "-" : Object.keys(scripts).join(" / ")),
      "- 测试与 CI：" + (scan === null ? "-" : asStringList(scan.tests).length + " 个测试目录 / CI " + asStringList(scan.ci).length + " 条"),
      "",
      "## 模块",
      ...(modules.length > 0 ? modules.map((item) => "- " + String(item.name) + "（" + String(item.files ?? 0) + " 文件 / 约 " + String(item.loc ?? 0) + " 行）") : ["- 以仓库现有结构为准"]),
      "",
      "## 接口与数据模型",
      "- 以仓库现状为准；检出未发现 OpenAPI/DDL 时，由开发任务补齐并在测试报告登记。",
      "",
      "## 部署",
      "- 测试环境按部署计划自动发布；生产目标需老板审批。",
      "",
    ].filter((line) => line !== "").join("\n");
  }

  private buildDoc(planRow: Row, head: string, artifact: string): string {
    return [
      "# 开发实现（自动驾驶 · 编码 agent）",
      "",
      "- 计划版本：v" + String(planRow.version),
      "- 生成时间：" + new Date().toISOString(),
      "- 编码 agent 结论：" + head,
      "",
      "## 产出摘要",
      artifact.slice(0, 2000),
      "",
    ].join("\n");
  }

  private testReportDoc(project: Row, planRow: Row, pipeline: Row, company: string): string {
    const runs = Array.isArray(pipeline.runs) ? (pipeline.runs as Row[]) : [];
    const rows = runs.map((run) => "| " + String(run.stage ?? "-") + " | " + String(run.command ?? "-") + " | " + String(run.status ?? "-") + " | " + String(run.exit_code ?? "-") + " |");
    return [
      "# 测试报告（自动驾驶自动生成）",
      "",
      "- 项目：" + String(project.name ?? "项目") + "（#" + String(project.id) + "）",
      company,
      "- 计划版本：v" + String(planRow.version),
      "- 生成时间：" + new Date().toISOString(),
      "- 流水线结论：" + String(pipeline.status ?? "-"),
      "",
      "| 阶段 | 命令 | 状态 | 退出码 |",
      "| :--- | :--- | :--- | :--- |",
      ...(rows.length > 0 ? rows : ["| - | 未识别到可执行脚本 | skipped | - |"]),
      "",
      "## 说明",
      "- 只执行仓库既有 lint/build/test 脚本，默认不安装依赖。",
      "- 失败时由编码 agent 修复后重跑；仍失败则阻塞并等老板裁决。",
      "",
    ].join("\n");
  }

  private releaseDoc(project: Row, planRow: Row, deploy: Row, company: string): string {
    return [
      "# 发布记录（自动驾驶自动生成）",
      "",
      "- 项目：" + String(project.name ?? "项目") + "（#" + String(project.id) + "）",
      company,
      "- 计划版本：v" + String(planRow.version),
      "- 测试环境发布状态：" + String(deploy.status ?? "-"),
      "- 发布单：" + String(deploy.release_id ?? "-") + " · 退出码：" + String(deploy.exit_code ?? "-"),
      deploy.healthUrl === undefined || deploy.healthUrl === null ? "" : "- 健康检查：" + String(deploy.healthUrl),
      "",
      "## 回滚预案",
      "- 保留上一版本制品与配置快照；失败回滚并记录发布单。",
      "",
      "## 生产发布",
      "- 待老板裁决（production_release）：测试环境通过后再执行生产发布与审批。",
      "",
    ].filter((line) => line !== "").join("\n");
  }

  private planAgentPrompt(project: Row, planRow: Row, content: Row, scan: Row | null, kind: "build" | "fix", dir: string, failure: string): string {
    const modules = Array.isArray(content.modules) ? (content.modules as Row[]).map((item) => String(item.name)).slice(0, 10) : [];
    const breakdown = asStringList(content.workBreakdown).slice(0, 10);
    const description = String(project.description ?? content.description ?? "");
    return [
      "项目：" + String(project.name ?? "") + "（#" + String(project.id) + "）",
      description === "" ? "" : "项目描述：" + description.slice(0, 300),
      "计划版本：v" + String(planRow.version),
      modules.length > 0 ? "计划模块：" + modules.join("、") : "计划模块：以仓库现有结构为准",
      breakdown.length > 0 ? "工作分解：" + breakdown.join("；") : "",
      scan === null ? "" : "仓库测试/CI：" + asStringList(scan.tests).length + " 个测试目录 / CI " + asStringList(scan.ci).length + " 条",
      kind === "fix" ? "失败上下文（最近一次流水线）：\n" + failure.slice(0, 1500) : "当前缺口：开发实现尚未补齐（仓库可能只有骨架）。",
      "",
      "工作目录：" + dir + "（你的当前工作目录）",
      "任务：按开发计划补齐欠缺的实现与测试，使仓库能构建并通过测试；修复时优先最小改动。",
      "约束：只改当前工作目录内文件；不执行 git push / svn commit；不引入新依赖；不删除现有文件；不读凭据；不写数据库。",
      "验证：优先运行仓库既有构建/测试命令（如 npm test / npm run build）。",
      "交付：Markdown；第一行一句话结论；随后列改动文件与验证结果；无法完成时第一行以「未完成：」开头并说明卡点。",
    ].filter((line) => line !== "").join("\n");
  }

  /** 推进一个项目一次（一个 tick 只做一个单元：文档/派单/流水线/发布，编码 agent 跨 tick 回收）。 */
  async advancePlan(projectId: number, options: Row = {}): Promise<Row> {
    await this.assertProject(projectId);
    const project = (await this.pool.query("SELECT id, name, description, tech_stack, archived_at, progress FROM biz.project WHERE id = $1", [projectId])).rows[0] as Row | undefined;
    if (project === undefined) throw new OpcError(ERR.AUTO_INVALID, `项目不存在：${projectId}`, 404);
    if (project.archived_at !== null && project.archived_at !== undefined) return { advanced: 0, projectId, skipped: "archived" };
    const planRow = (await this.pool.query("SELECT id, version, content, generated_at, status FROM stat.project_plan WHERE project_id = $1 AND plan_kind = 'dev' ORDER BY version DESC LIMIT 1", [projectId])).rows[0] as Row | undefined;
    if (planRow === undefined) return { advanced: 0, projectId, skipped: "no_plan" };
    const checkout = (await this.pool.query("SELECT id, workspace_path, vcs_kind FROM ref.project_checkout WHERE project_id = $1 AND status = 'ok' AND workspace_path IS NOT NULL ORDER BY id DESC LIMIT 1", [projectId])).rows[0] as Row | undefined;
    const dirRaw = checkout?.workspace_path;
    if (checkout === undefined || dirRaw === null || dirRaw === undefined) return { advanced: 0, projectId, skipped: "no_workspace" };
    const dir = String(dirRaw);
    if (!(await fileExists(dir))) return { advanced: 0, projectId, skipped: "workspace_missing" };
    const planContent = (planRow.content ?? {}) as Row;
    const company = await this.companyDocLine();

    const optionRun = options.runId;
    let runId: number | null = optionRun === undefined || optionRun === null ? null : Number(optionRun);
    let resumed = false;
    if (runId === null) {
      const running = await this.pool.query("SELECT id FROM stat.project_autopilot_run WHERE project_id = $1 AND trigger = 'plan' AND status = 'running' AND started_at >= now() - interval '6 hours' ORDER BY id DESC LIMIT 1", [projectId]);
      if (running.rows.length > 0) {
        runId = Number((running.rows[0] as Row).id);
        resumed = true;
      } else {
        runId = await this.startPlanRun(projectId);
      }
    }
    if (planRow.status === "draft") await this.pool.query("UPDATE stat.project_plan SET status = 'active' WHERE id = $1", [planRow.id]);

    let reload = await this.readPlanRun(runId);
    const waiting = reload.steps.find((step) => step.status === "running" && step.data !== undefined && typeof (step.data as Row).agentRunId === "string");
    if (waiting !== undefined) {
      const polled = await this.pollPlanAgent(projectId, runId, waiting.stage, dir, checkout, planRow, waiting.data as Row);
      if (polled.status === "waiting") return { advanced: 0, projectId, runId, waiting: true, task: waiting.stage, resumed };
      if (polled.status === "failed" && polled.blocked !== undefined) return polled.blocked;
      reload = await this.readPlanRun(runId);
      const afterPoll = await this.planTaskStates(dir, reload.steps);
      const remaining = afterPoll.find((task) => task.status !== "ok");
      if (remaining === undefined) return this.finishPlan(projectId, runId, dir, checkout, planRow, reload.steps, { completed: true }, afterPoll);
      return { advanced: 1, projectId, runId, task: waiting.stage, agentReclaimed: true, resumed, nextTask: remaining.key };
    }

    const tasks = await this.planTaskStates(dir, reload.steps);
    const next = tasks.find((task) => task.status !== "ok");
    if (next === undefined) return this.finishPlan(projectId, runId, dir, checkout, planRow, reload.steps, { completed: true }, tasks);

    const taskKey = String(next.key);
    // 时间表门控：仅后台自动推进受控（options.scheduled），老板手动「执行」不受限。
    if (options.scheduled === true) {
      const settings = await this.getSettings();
      if (settings.followSchedule) {
        const hold = this.scheduleHold(planContent, taskKey, new Date());
        if (hold !== null) return { advanced: 0, projectId, runId, scheduleHold: true, task: taskKey, holdReason: hold };
      }
    }
    const scan = await this.latestScan(projectId);
    if (taskKey === "freeze") {
      const rel = await this.writePlanArtifact(dir, "freeze", this.scopeDoc(project, planRow, planContent, company));
      await this.markPlanStep(runId, "freeze", "ok", "已生成范围与验收：" + rel);
    } else if (taskKey === "design") {
      const rel = await this.writePlanArtifact(dir, "design", this.architectureDoc(project, planRow, planContent, scan, company));
      await this.markPlanStep(runId, "design", "ok", "已生成架构说明：" + rel);
    } else if (taskKey === "build") {
      if (this.agents === undefined) {
        return this.blockPlan(projectId, runId, dir, checkout, planRow, reload.steps, "build", "coding_agent", "未配置编码 agent：无法自动补齐实现。是否改人工实现或启用 dsh-super-agents？");
      }
      const prompt = this.planAgentPrompt(project, planRow, planContent, scan, "build", dir, "");
      const dispatched = await this.dispatchCodingSafe(projectId, dir, prompt);
      if (dispatched === null) {
        return this.blockPlan(projectId, runId, dir, checkout, planRow, reload.steps, "build", "coding_agent", "编码 agent 派活失败（dsh-super-agents 不可达或员工未部署）：是否改人工实现？");
      }
      await this.markPlanStep(runId, "build", "running", "已派编码 agent（run " + dispatched.runId + "），等待产出", { agentRunId: dispatched.runId, agentKind: "build", agentStartedAt: new Date().toISOString() });
      return { advanced: 0, projectId, runId, waiting: true, task: "build", agentRunId: dispatched.runId };
    } else if (taskKey === "verify") {
      if (scan === null) {
        return this.blockPlan(projectId, runId, dir, checkout, planRow, reload.steps, "verify", "scan_missing", "没有扫描结果，无法生成流水线：先执行一次自动驾驶。");
      }
      const pipeline = await this.runPipeline(projectId, Number(checkout.id), dir, scan, {});
      if (pipeline.status !== "ok") {
        const failed = (pipeline.runs as Row[]).filter((run) => run.status === "failed");
        const logTail = failed.map((run) => String(run.stage) + " " + String(run.command) + " → " + String(run.exit_code ?? "-") + "\n" + String(run.log_tail ?? "").slice(-1200)).join("\n");
        const envMissing = /缺少 OPC_|OPC_TEST_DSN|OPC_PG_DSN|ECONNREFUSED|password authentication failed/i.test(logTail);
        if (envMissing) {
          return this.blockPlan(projectId, runId, dir, checkout, planRow, reload.steps, "verify", "pipeline_env", "流水线缺少运行环境（数据库连接串/环境变量）：是否在检出目录补 .env 或调整流水线？");
        }
        if (this.agents !== undefined) {
          const prompt = this.planAgentPrompt(project, planRow, planContent, scan, "fix", dir, logTail);
          const dispatched = await this.dispatchCodingSafe(projectId, dir, prompt);
          if (dispatched !== null) {
            await this.markPlanStep(runId, "verify", "running", "流水线未通过，已派编码 agent 修复（run " + dispatched.runId + "）", { agentRunId: dispatched.runId, agentKind: "fix", agentStartedAt: new Date().toISOString() });
            return { advanced: 0, projectId, runId, waiting: true, task: "verify", agentRunId: dispatched.runId };
          }
        }
        return this.blockPlan(projectId, runId, dir, checkout, planRow, reload.steps, "verify", "pipeline_failed", "自动流水线未通过且无编码 agent 可用：先修代码还是调整流水线？");
      }
      const rel = await this.writePlanArtifact(dir, "verify", this.testReportDoc(project, planRow, pipeline, company));
      await this.markPlanStep(runId, "verify", "ok", "流水线通过，已生成测试报告：" + rel);
    } else if (taskKey === "release") {
      let deploy: Row;
      try {
        deploy = await this.deployTestEnvironment(projectId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return this.blockPlan(projectId, runId, dir, checkout, planRow, reload.steps, "release", "deploy_executor", "测试环境发布未执行：" + message.slice(0, 160));
      }
      if (deploy.status !== "ok") {
        const topic = deploy.status === "pending" ? "deploy_executor" : "deploy_failed";
        return this.blockPlan(projectId, runId, dir, checkout, planRow, reload.steps, "release", topic, deploy.status === "pending" ? "测试环境发布未配置执行命令：如何自动发布？" : "测试环境发布失败：回滚还是修复后重发？");
      }
      await this.recordDecision(projectId, {
        topic: "production_release",
        riskLevel: "high",
        question: "测试环境已发布并通过健康检查：是否批准发布生产？",
        options: [
          { label: "批准生产发布", impact: "按部署计划执行生产发布与审批" },
          { label: "先验收测试环境", impact: "生产发布暂缓" },
        ],
      }, { allowRepeat: true });
      const rel = await this.writePlanArtifact(dir, "release", this.releaseDoc(project, planRow, deploy, company));
      await this.markPlanStep(runId, "release", "ok", "测试环境已发布，已生成发布记录：" + rel);
    }

    reload = await this.readPlanRun(runId);
    const after = await this.planTaskStates(dir, reload.steps);
    if (after.every((task) => task.status === "ok")) return this.finishPlan(projectId, runId, dir, checkout, planRow, reload.steps, { completed: true }, after);
    const nextTask = after.find((task) => task.status !== "ok");
    return { advanced: 1, projectId, runId, task: taskKey, nextTask: nextTask?.key ?? null, resumed };
  }

  /** 读自动驾驶全局设置（缺省用默认值）。 */
  async getSettings(): Promise<AutopilotSettings> {
    const row = (await this.pool.query("SELECT value FROM ref.shared_setting WHERE key = $1", [AUTOPILOT_SETTINGS_KEY])).rows[0] as Row | undefined;
    return normalizeSettings((row?.value ?? null) as Row | null);
  }

  /** 写自动驾驶全局设置（部分字段可省，校验后落库）。 */
  async updateSettings(input: Row): Promise<AutopilotSettings> {
    const current = await this.getSettings();
    const next = normalizeSettings({
      parallelProjects: input.parallelProjects ?? current.parallelProjects,
      followSchedule: input.followSchedule ?? current.followSchedule,
      stepsPerTick: input.stepsPerTick ?? current.stepsPerTick,
    });
    if (input.parallelProjects !== undefined && !Number.isFinite(Number(input.parallelProjects))) {
      throw new OpcError(ERR.AUTO_INVALID, "parallelProjects 必须是 1–8 的整数", 400);
    }
    if (input.stepsPerTick !== undefined && !Number.isFinite(Number(input.stepsPerTick))) {
      throw new OpcError(ERR.AUTO_INVALID, "stepsPerTick 必须是 1–5 的整数", 400);
    }
    if (input.followSchedule !== undefined && typeof input.followSchedule !== "boolean") {
      throw new OpcError(ERR.AUTO_INVALID, "followSchedule 必须是布尔值", 400);
    }
    await this.pool.query(
      `INSERT INTO ref.shared_setting (key, value, updated_at) VALUES ($1,$2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [AUTOPILOT_SETTINGS_KEY, JSON.stringify(next)],
    );
    await this.audit.record({ actor: "boss", action: "project.autopilot.settings.update", result: "ok", objectType: "Setting", objectId: AUTOPILOT_SETTINGS_KEY, payload: next });
    return next;
  }

  /** 时间表门控：按时间表推进时，下一阶段计划开工日期未到则挂起等待。 */
  private scheduleHold(planContent: Row, taskKey: string, now: Date): string | null {
    const phases = Array.isArray(planContent.phases) ? (planContent.phases as Row[]) : [];
    const phase = phases.find((item) => String(item.key) === taskKey);
    if (phase === undefined) return null;
    const startRaw = phase.startDate ?? phase.start_date;
    if (typeof startRaw !== "string" || startRaw === "") return null;
    const start = Date.parse(startRaw + "T00:00:00");
    if (!Number.isFinite(start) || now.getTime() >= start) return null;
    return `计划开工 ${startRaw}，按时间表推进，到期自动继续`;
  }

  /**
   * 回收僵尸运行：进程重启/崩溃后，running 标记可能永久残留。
   * 超过续跑窗口（6 小时）的运行既不会被 advancePlan 续跑，又会命中候选查询的
   * 「存在 running 即排除」，导致所有项目永久 no_candidate。这里统一判 failed 放行。
   */
  private async reapStaleRuns(): Promise<number[]> {
    const stale = await this.pool.query(
      "SELECT id, project_id FROM stat.project_autopilot_run WHERE status = 'running' AND started_at < now() - interval '6 hours' ORDER BY id",
    );
    const reaped: number[] = [];
    for (const row of stale.rows as Row[]) {
      const runId = Number(row.id);
      await this.finishRun(runId, "failed", null, "运行超过 6 小时仍处于 running（进程重启/崩溃残留），自动回收");
      await this.record("project.autopilot.run.reaped", Number(row.project_id), { runId });
      reaped.push(runId);
    }
    return reaped;
  }

  /** 后台定时任务的入口：先回收等待中的计划运行，再按并发数挑项目推进。 */
  async autoAdvanceNext(now: Date = new Date()): Promise<Row> {
    await this.reapStaleRuns();
    const settings = await this.getSettings();
    const running = await this.pool.query("SELECT id, project_id FROM stat.project_autopilot_run WHERE trigger = 'plan' AND status = 'running' AND started_at >= now() - interval '6 hours' ORDER BY id LIMIT 1");
    if (running.rows.length > 0) {
      const row = running.rows[0] as Row;
      return this.advancePlan(Number(row.project_id), { runId: Number(row.id), scheduled: true });
    }
    const candidates = await this.pool.query<Row>(
      `SELECT p.id,
              (SELECT max(pl.generated_at) FROM stat.project_plan pl WHERE pl.project_id = p.id AND pl.plan_kind = 'dev') AS plan_at,
              (SELECT max(c.checked_out_at) FROM ref.project_checkout c WHERE c.project_id = p.id AND c.status = 'ok') AS checkout_at,
              (SELECT max(r.started_at) FROM stat.project_autopilot_run r WHERE r.project_id = p.id AND r.trigger = 'plan') AS auto_at,
              pr.ended_at AS last_auto_ended_at, pr.result AS last_auto_result
       FROM biz.project p
       LEFT JOIN LATERAL (SELECT ended_at, result FROM stat.project_autopilot_run r WHERE r.project_id = p.id AND r.trigger = 'plan' AND r.status = 'ok' ORDER BY r.id DESC LIMIT 1) pr ON true
       WHERE p.archived_at IS NULL
         AND EXISTS (SELECT 1 FROM stat.project_plan pl WHERE pl.project_id = p.id AND pl.plan_kind = 'dev')
         AND EXISTS (SELECT 1 FROM ref.project_checkout c WHERE c.project_id = p.id AND c.status = 'ok' AND c.workspace_path IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM stat.project_autopilot_run r WHERE r.project_id = p.id AND r.status = 'running')
       ORDER BY auto_at NULLS FIRST, p.id
       LIMIT 20`,
    );
    const results: Row[] = [];
    for (const row of candidates.rows) {
      if (results.length >= settings.parallelProjects) break;
      const projectId = Number(row.id);
      const last = (row.last_auto_result ?? null) as Row | null;
      const endedRaw = row.last_auto_ended_at;
      const endedAt = endedRaw === null || endedRaw === undefined ? null : Date.parse(String(endedRaw));
      const planAt = row.plan_at === null || row.plan_at === undefined ? 0 : Date.parse(String(row.plan_at));
      const checkoutAt = row.checkout_at === null || row.checkout_at === undefined ? 0 : Date.parse(String(row.checkout_at));
      if (last !== null && last.completed === true && endedAt !== null && endedAt >= planAt && endedAt >= checkoutAt) continue;
      if (last !== null && last.blocked === true && endedAt !== null && now.getTime() - endedAt < 30 * 60 * 1000) continue;
      if (last !== null && last.blocked === true && typeof last.blockTopic === "string") {
        const pending = await this.pool.query("SELECT 1 FROM stat.project_decision WHERE project_id = $1 AND topic = $2 AND status = 'pending' LIMIT 1", [projectId, last.blockTopic]);
        if (pending.rows.length > 0) continue;
      }
      // 全速模式：同一轮连续推进多步（每步仍受等待/阻塞保护）；按时间表模式维持一轮一步。
      const maxSteps = settings.followSchedule ? 1 : settings.stepsPerTick;
      let attempted: Row | null = null;
      for (let step = 0; step < maxSteps; step += 1) {
        attempted = await this.advancePlan(projectId);
        // 工作副本已被清理（/tmp 清理、磁盘迁移）时继续尝试下一个项目，避免卡在同一个失效项目上
        if (attempted.skipped === "workspace_missing" || attempted.skipped === "no_workspace") break;
        if (attempted.waiting === true || attempted.blocked === true || attempted.completed === true || attempted.scheduleHold === true) break;
        if (attempted.advanced !== 1) break;
      }
      if (attempted === null) continue;
      if (attempted.skipped === "workspace_missing" || attempted.skipped === "no_workspace") continue;
      results.push(attempted);
    }
    if (results.length === 0) return { advanced: 0, reason: "no_candidate" };
    if (results.length === 1) return results[0];
    return { advanced: results.reduce((sum, item) => sum + (Number(item.advanced) || 0), 0), projects: results };
  }


  // ---------------------------------------------------------------- 对外入口

  async bootstrap(projectId: number, repo: RepositoryInput, options: Row = {}): Promise<Row> {
    await this.assertProject(projectId);
    if (repo === undefined || repo === null || typeof repo.url !== "string") {
      throw new OpcError(ERR.AUTO_INVALID, "repositoryUrl 必须提供", 400);
    }
    // 先完成入参校验，再登记/检出：非法地址、git 误传 revision、非法修订号都不产生脏记录
    const kind = repoKind(repo);
    repoUrl(repo.url, kind);
    if (kind === "svn") svnRevision(repo.revision);
    if (kind === "git" && repo.revision !== undefined && repo.revision !== "") {
      throw new OpcError(ERR.AUTO_INVALID, "revision 仅用于 SVN 版本库", 400);
    }
    const trigger = options.trigger === "idea" ? "idea" : options.trigger === "api" ? "api" : "manual";
    const runId = await this.startRun(projectId, trigger);
    try {
      const registered = await this.registerRepository(projectId, repo, kind);
      await this.advanceRun(runId, "checkout");
      const checkout = await this.checkout(projectId, Number(registered.id), repo, kind);
      await this.pool.query("UPDATE stat.project_autopilot_run SET checkout_id = $2 WHERE id = $1", [runId, Number(checkout.id)]);
      await this.advanceRun(runId, "scan");
      const scan = await this.scan(String(checkout.dir));
      await this.advanceRun(runId, "profile");
      await this.applyProfile(projectId, repo, checkout, scan, kind);
      const checkoutId = Number(checkout.id);
      await this.advanceRun(runId, "scaffold");
      const scaffold = options.scaffold === false ? null : await this.generateScaffold(projectId, checkoutId, String(checkout.dir), scan, kind);
      if (scaffold === null) await this.skipRunStage(runId, "scaffold", "按参数跳过代码骨架");
      await this.advanceRun(runId, "pipeline");
      const pipeline = options.pipeline === false ? null : await this.runPipeline(projectId, checkoutId, String(checkout.dir), scan, options);
      if (pipeline === null) await this.skipRunStage(runId, "pipeline", "按参数跳过测试流水线");
      await this.advanceRun(runId, "plans");
      const plans = await this.generatePlans(projectId, repo, scan);
      await this.advanceRun(runId, "deploy");
      let deploy: Row | null = null;
      if (options.deployTest === false) {
        await this.skipRunStage(runId, "deploy", "按参数跳过测试环境发布");
      } else {
        try {
          deploy = await this.deployTestEnvironment(projectId, { healthUrl: options.healthUrl });
        } catch (error) {
          if (!(error instanceof OpcError)) throw error;
          // 无测试环境/发布条件缺失不伪造成功：记跳过并让裁决队列承接
          await this.skipRunStage(runId, "deploy", `测试环境发布未执行：${error.message.slice(0, 200)}`);
        }
      }
      await this.advanceRun(runId, "decisions");
      const decisions = await this.createDecisions(projectId, repo, scan, { scaffold, pipeline, deploy });
      await this.advanceRun(runId, "done");
      await this.pool.query(
        `INSERT INTO stat.project_scan (project_id, checkout_id, languages, manifests, structure, tests, ci, findings, status)
         VALUES ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6::jsonb,$7::jsonb,$8::jsonb,'ok')`,
        [projectId, Number(checkout.id), JSON.stringify(scan.languages), JSON.stringify(scan.manifests), JSON.stringify(scan.structure), JSON.stringify(scan.tests), JSON.stringify(scan.ci), JSON.stringify({ stack: scan.stack, loc: scan.loc, fileCount: scan.fileCount, content: scan.content })],
      );
      const result: Row = {
        projectId,
        repository: { id: registered.id, url: repo.url, kind, branch: checkout.branch, reused: registered.reused === true },
        checkout: { vcs: kind, commit: checkout.commitSha ?? null, revision: checkout.revision ?? null, files: checkout.files, bytes: checkout.bytes, status: checkout.status },
        scan: {
          languages: scan.languages,
          frameworks: (scan.stack as Row).frameworks,
          packageManager: (scan.stack as Row).packageManager,
          tests: scan.tests,
          ci: scan.ci,
          loc: scan.loc,
          description: (scan.content as Row).description ?? null,
          modules: (scan.content as Row).modules ?? [],
        },
        scaffold,
        pipeline,
        plans,
        deploy,
        decisions,
        readyForProduction: false,
      };
      await this.finishRun(runId, "ok", result, null);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.finishRun(runId, "failed", null, message.slice(0, 500)).catch(() => undefined);
      throw error;
    }
  }

  /** 状态口径与展示字段（列表/详情共用）。 */
  private projectRowStatus(projectRow: Row, currentRun: Row | null, latestRun: Row | null, pendingDecisions: number, planCount: number): string {
    return deriveAutopilotStatus({
      archived: projectRow.archived_at !== null && projectRow.archived_at !== undefined,
      currentRun,
      latestRun,
      pendingDecisions,
      planCount,
    });
  }

  private buildRoadmap(plans: Row[], milestones: Row[]): Row {
    const latestByKind: Record<string, Row> = {};
    for (const plan of plans) {
      const kind = String(plan.plan_kind ?? "");
      const previous = latestByKind[kind];
      if (previous === undefined || Number(plan.version) > Number(previous.version)) latestByKind[kind] = plan;
    }
    const devContent = (latestByKind.dev?.content ?? {}) as Row;
    const phases = Array.isArray(devContent.phases) ? devContent.phases : [];
    const weeks = typeof devContent.weeks === "number" ? devContent.weeks : null;
    const planList = ["dev", "test", "deploy"]
      .filter((kind) => latestByKind[kind] !== undefined)
      .map((kind) => ({
        planKind: kind,
        version: latestByKind[kind].version,
        title: latestByKind[kind].title,
        status: latestByKind[kind].status,
        generatedAt: latestByKind[kind].generated_at,
        content: latestByKind[kind].content ?? {},
      }));
    const firstPhase = phases[0] as Row | undefined;
    const lastPhase = phases.length > 0 ? (phases[phases.length - 1] as Row) : undefined;
    const firstMilestone = milestones[0];
    const lastMilestone = milestones.length > 0 ? milestones[milestones.length - 1] : undefined;
    return {
      weeks,
      startDate: firstPhase?.startDate ?? firstMilestone?.target_date ?? null,
      endDate: lastPhase?.endDate ?? lastMilestone?.target_date ?? null,
      milestones: milestones.map((item) => ({
        id: Number(item.id),
        name: item.name,
        stage: item.stage,
        targetDate: item.target_date,
        actualDate: item.actual_date,
        status: item.status,
        owner: item.owner,
        evidence: item.evidence,
      })),
      phases,
      plans: planList,
    };
  }

  /** 自动驾驶项目列表：状态、当前执行、最近执行、计划/待裁决计数（默认只看未归档）。 */
  async listProjects(filter: "active" | "archived" | "all" = "active"): Promise<Row> {
    const result = await this.pool.query(
      `SELECT p.id, p.name, p.description, p.stage, p.project_type, p.progress, p.archived_at, p.archive_reason,
              (SELECT row_to_json(c) FROM (
                 SELECT status, vcs_kind, branch, commit_sha, revision, file_count, checked_out_at
                 FROM ref.project_checkout WHERE project_id = p.id ORDER BY id DESC LIMIT 1
               ) c) AS checkout,
              (SELECT row_to_json(r) FROM (
                 SELECT id, trigger, status, stage, stage_label, started_at, ended_at
                 FROM stat.project_autopilot_run WHERE project_id = p.id ORDER BY id DESC LIMIT 1
               ) r) AS run,
              (SELECT row_to_json(d) FROM (
                 SELECT kind, url, default_ref FROM ref.code_repository WHERE project_id = p.id ORDER BY id DESC LIMIT 1
               ) d) AS repository,
              (SELECT count(DISTINCT pl.plan_kind)::int FROM stat.project_plan pl WHERE pl.project_id = p.id) AS plan_count,
              (SELECT count(*)::int FROM stat.project_decision dc WHERE dc.project_id = p.id AND dc.status = 'pending') AS pending_decisions
       FROM biz.project p
       ORDER BY p.archived_at NULLS FIRST, p.id DESC
       LIMIT 500`,
    );
    const items = result.rows.map((row) => {
      const rawCheckout = row.checkout as Row | null;
      const rawRun = row.run as Row | null;
      const rawRepository = row.repository as Row | null;
      const checkout = rawCheckout === null ? null : {
        status: rawCheckout.status,
        vcsKind: rawCheckout.vcs_kind,
        branch: rawCheckout.branch,
        commitSha: rawCheckout.commit_sha,
        revision: rawCheckout.revision,
        fileCount: rawCheckout.file_count,
        checkedOutAt: rawCheckout.checked_out_at,
      };
      const run: Row | null = rawRun === null ? null : {
        id: Number(rawRun.id),
        trigger: rawRun.trigger,
        status: rawRun.status,
        stage: rawRun.stage,
        stageLabel: rawRun.stage_label,
        startedAt: rawRun.started_at,
        endedAt: rawRun.ended_at,
        durationMs: durationBetween(rawRun.started_at, rawRun.ended_at),
      };
      const planCount = Number(row.plan_count ?? 0);
      const pendingDecisions = Number(row.pending_decisions ?? 0);
      const status = deriveAutopilotStatus({
        archived: row.archived_at !== null && row.archived_at !== undefined,
        currentRun: run !== null && run.status === "running" ? run : null,
        latestRun: run,
        pendingDecisions,
        planCount,
      });
      return {
        id: Number(row.id),
        name: row.name,
        description: row.description ?? null,
        stage: row.stage,
        projectType: row.project_type ?? null,
        progress: row.progress ?? 0,
        status,
        statusLabel: STATUS_LABELS[status] ?? status,
        archivedAt: row.archived_at ?? null,
        archiveReason: row.archive_reason ?? null,
        repository: rawRepository === null ? null : { kind: rawRepository.kind, url: rawRepository.url, defaultRef: rawRepository.default_ref ?? null },
        lastCheckout: checkout,
        currentRun: run !== null && run.status === "running" ? { id: run.id, status: run.status, stage: run.stage, stageLabel: run.stageLabel, startedAt: run.startedAt } : null,
        lastRun: run,
        planCount,
        pendingDecisions,
      };
    });
    const filtered = filter === "archived"
      ? items.filter((item) => item.status === "archived")
      : filter === "all"
        ? items
        : items.filter((item) => item.status !== "archived");
    const counts = {
      total: items.length,
      active: items.filter((item) => item.status !== "archived").length,
      archived: items.filter((item) => item.status === "archived").length,
      running: items.filter((item) => item.status === "running").length,
      waitingDecision: items.filter((item) => item.status === "waiting_decision").length,
      ready: items.filter((item) => item.status === "ready").length,
      failed: items.filter((item) => item.status === "failed").length,
      notStarted: items.filter((item) => item.status === "not_started").length,
    };
    return { items: filtered, counts };
  }

  /** 归档/恢复项目：只改标记，不删除检出、计划、执行记录与裁决。 */
  async setArchived(projectId: number, archived: boolean, reason: string | null = null): Promise<Row> {
    await this.assertProject(projectId);
    const result = await this.pool.query(
      `UPDATE biz.project
       SET archived_at = CASE WHEN $2 THEN now() ELSE NULL END,
           archive_reason = CASE WHEN $2 THEN $3 ELSE NULL END
       WHERE id = $1
       RETURNING id, archived_at, archive_reason`,
      [projectId, archived, archived ? reason?.slice(0, 200) ?? null : null],
    );
    const row = result.rows[0] as Row | undefined;
    if (row === undefined) throw new OpcError(ERR.AUTO_INVALID, `项目不存在：${projectId}`, 404);
    await this.record(archived ? "project.autopilot.archive" : "project.autopilot.unarchive", projectId, { reason: archived ? reason : null });
    return { id: Number(row.id), archivedAt: row.archived_at ?? null, archiveReason: row.archive_reason ?? null };
  }


  async summary(projectId: number): Promise<Row> {
    await this.assertProject(projectId);
    const [checkout, scan, plans, decisions, project, scaffold, pipeline, deploy, runs, milestones] = await Promise.all([
      this.pool.query("SELECT * FROM ref.project_checkout WHERE project_id = $1 ORDER BY id DESC LIMIT 1", [projectId]),
      this.pool.query("SELECT * FROM stat.project_scan WHERE project_id = $1 ORDER BY id DESC LIMIT 1", [projectId]),
      this.pool.query("SELECT id, plan_kind, version, title, status, content, generated_at FROM stat.project_plan WHERE project_id = $1 ORDER BY plan_kind, version DESC", [projectId]),
      this.pool.query("SELECT id, topic, question, options, risk_level, status, decision, decided_by, decided_at FROM stat.project_decision WHERE project_id = $1 ORDER BY id", [projectId]),
      this.pool.query("SELECT id, name, stage, project_type, description, tech_stack, software_profile, archived_at, archive_reason FROM biz.project WHERE id = $1", [projectId]),
      this.pool.query("SELECT * FROM stat.project_scaffold WHERE project_id = $1 ORDER BY id DESC LIMIT 1", [projectId]),
      this.pool.query("SELECT * FROM stat.project_pipeline_run WHERE project_id = $1 ORDER BY id DESC LIMIT 10", [projectId]),
      this.pool.query("SELECT * FROM stat.project_deploy_run WHERE project_id = $1 ORDER BY id DESC LIMIT 5", [projectId]),
      this.pool.query("SELECT * FROM stat.project_autopilot_run WHERE project_id = $1 ORDER BY id DESC LIMIT 10", [projectId]),
      this.pool.query("SELECT * FROM biz.project_milestone WHERE project_id = $1 ORDER BY target_date, id", [projectId]),
    ]);
    const projectRow = (project.rows[0] ?? {}) as Row;
    const pendingDecisions = (decisions.rows as Array<{ status: string }>).filter((item) => item.status === "pending").length;
    const runRows = runs.rows;
    const currentRunRow = runRows.find((row) => row.status === "running") ?? null;
    const latestRunRow = runRows.length > 0 ? runRows[0] : null;
    const status = this.projectRowStatus(projectRow, currentRunRow, latestRunRow, pendingDecisions, plans.rows.length);
    const planRunRow = runRows.find((row) => row.trigger === "plan") ?? null;
    return {
      projectId,
      project: projectRow.id === undefined ? null : {
        id: Number(projectRow.id),
        name: projectRow.name,
        stage: projectRow.stage,
        projectType: projectRow.project_type ?? null,
        description: projectRow.description ?? null,
        archivedAt: projectRow.archived_at ?? null,
        archiveReason: projectRow.archive_reason ?? null,
      },
      status,
      statusLabel: STATUS_LABELS[status] ?? status,
      description: projectRow.description ?? null,
      descriptionSource: ((projectRow.software_profile ?? {}) as Row).descriptionSource ?? null,
      archivedAt: projectRow.archived_at ?? null,
      archiveReason: projectRow.archive_reason ?? null,
      checkout: checkout.rows[0] ?? null,
      scan: scan.rows[0] ?? null,
      plans: plans.rows,
      decisions: decisions.rows,
      pendingDecisions,
      profile: projectRow.id === undefined ? null : projectRow,
      scaffold: scaffold.rows[0] ?? null,
      pipeline: pipeline.rows,
      deploy: deploy.rows,
      runs: runRows.map(mapRunRow),
      currentRun: currentRunRow === null ? null : mapRunRow(currentRunRow),
      planExecution: planRunRow === null ? null : planExecutionOf(planRunRow),
      roadmap: this.buildRoadmap(plans.rows, milestones.rows),
      milestones: milestones.rows,
    };
  }

  /** 供其他服务登记单条裁决（如创意项目缺版本库）。同项目同 topic 只登记一次。 */
  async recordDecision(projectId: number, input: { topic: string; question: string; options?: Array<{ label: string; impact: string }>; riskLevel?: string; payload?: Row }, options: { allowRepeat?: boolean } = {}): Promise<Row> {
    await this.assertProject(projectId);
    // 计划自动推进的阻塞是「新事件」：allowRepeat 时每次阻塞都新起一条 pending 裁决，
    // 不复用历史上已裁决的同 topic（否则老板看不到新的失败，也不会再有 pending 可判）。
    if (options.allowRepeat !== true) {
      const existing = await this.pool.query("SELECT * FROM stat.project_decision WHERE project_id = $1 AND topic = $2 LIMIT 1", [projectId, input.topic]);
      if (existing.rows.length > 0) return existing.rows[0] as Row;
    }
    const result = await this.pool.query(
      `INSERT INTO stat.project_decision (project_id, topic, question, options, risk_level, status, payload)
       VALUES ($1,$2,$3,$4::jsonb,$5,'pending',$6::jsonb) RETURNING *`,
      [projectId, input.topic.slice(0, 32), input.question.slice(0, 1000), JSON.stringify(input.options ?? []), input.riskLevel ?? "medium", JSON.stringify(input.payload ?? {})],
    );
    await this.record("project.decision.record", projectId, { topic: input.topic, riskLevel: input.riskLevel ?? "medium" });
    const row = result.rows[0] as Row;
    if (this.wechat !== undefined) await this.wechat.enqueueDecision(projectId, row).catch(() => undefined);
    return row;
  }

  async listPlans(projectId: number): Promise<Row[]> {
    await this.assertProject(projectId);
    const result = await this.pool.query("SELECT * FROM stat.project_plan WHERE project_id = $1 ORDER BY plan_kind, version DESC", [projectId]);
    return result.rows;
  }

  async listDecisions(projectId: number, status: string | null = null): Promise<Row[]> {
    await this.assertProject(projectId);
    const result = await this.pool.query(
      `SELECT * FROM stat.project_decision WHERE project_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY risk_level DESC, id`,
      [projectId, status],
    );
    return result.rows;
  }

  async decide(projectId: number, decisionId: number, input: Row): Promise<Row> {
    await this.assertProject(projectId);
    const decision = str(input.decision, "decision") as string;
    const decidedBy = str(input.decidedBy ?? "boss", "decidedBy") as string;
    const result = await this.pool.query(
      `UPDATE stat.project_decision
       SET status = 'decided', decision = $3, decided_by = $4, decided_at = now()
       WHERE id = $2 AND project_id = $1 AND status = 'pending' RETURNING *`,
      [projectId, decisionId, decision, decidedBy],
    );
    const row = result.rows[0] as Row | undefined;
    if (row === undefined) throw new OpcError(ERR.AUTO_DECISION, `裁决项不存在或已处理：${decisionId}`, 404);
    await this.record("project.decision.decide", projectId, { decisionId, decision, decidedBy });
    return row;
  }
}
