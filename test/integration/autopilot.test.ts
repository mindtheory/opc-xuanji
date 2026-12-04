/**
 * 项目自动驾驶集成测试（SRS-105 REQ-PRJ-027..030）：
 * 建项目时填写版本库 → 自动检出（本地仓库夹具）→ 静态扫描 → 回填档案 →
 * 生成开发/测试/部署计划 → 仅需老板裁决的事项进入裁决队列。
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, writeFile, chmod, readFile, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "../../src/db/pool.ts";
import { makePool, resetDb } from "../helpers.ts";
import { AuditService } from "../../src/audit/audit.ts";
import { ViewService } from "../../src/platform/views.ts";
import { TokenService } from "../../src/platform/token.ts";
import { ConflictService } from "../../src/platform/conflict.ts";
import { WorkflowRegistry } from "../../src/workflow/registry.ts";
import { WorkflowRunner } from "../../src/workflow/instances.ts";
import { Verifier } from "../../src/workflow/verifier.ts";
import { Scheduler } from "../../src/scheduler/engine.ts";
import { defaultTasks } from "../../src/scheduler/tasks/index.ts";
import { startApiServer, type ApiContext } from "../../src/api/http.ts";
import { DashboardService } from "../../src/web/dashboard.ts";
import { IngestService, MemoryService, RadarService, SessionGrantService } from "../../src/web/services.ts";
import { EmployeePackageService } from "../../src/employees/package.ts";
import { ProjectSoftwareService } from "../../src/domains/project/software.ts";
import { ProjectAutopilotService } from "../../src/domains/project/autopilot.ts";
import { IntelPipelineService } from "../../src/domains/intel/daily.ts";
import { AdminService } from "../../src/domains/admin/service.ts";

const exec = promisify(execFile);
let pool: Pool;
let server: Server;
let base = "";
let fixtureRepo = "";
let workspaceRoot = "";

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

/** 造一个本地 git 仓库夹具：Node/Express + 测试目录 + Dockerfile，无 LICENSE / 无 CI。 */
async function makeFixtureRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "opc-fixture-"));
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "test"), { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "fixture-app", version: "1.0.0", dependencies: { express: "^4.19.0" }, scripts: { test: "node --test" } }, null, 2));
  await writeFile(join(dir, "src/index.js"), "const express = require('express');\nconst app = express();\napp.get('/health', (req, res) => res.json({ ok: true }));\nmodule.exports = app;\n");
  await writeFile(join(dir, "test/app.test.js"), "import assert from 'node:assert';\nassert.ok(true);\n");
  await writeFile(join(dir, "Dockerfile"), "FROM node:24-alpine\nWORKDIR /app\nCOPY . .\nCMD [\"node\", \"src/index.js\"]\n");
  await writeFile(join(dir, "README.md"), "# fixture-app\n\n自动检出夹具：用于验证自动驾驶从版本库抽取项目描述。\n");
  await exec("git", ["init", "-q", "-b", "main", dir]);
  await exec("git", ["-C", dir, "-c", "user.name=fixture", "-c", "user.email=fixture@example.com", "add", "-A"]);
  await exec("git", ["-C", dir, "-c", "user.name=fixture", "-c", "user.email=fixture@example.com", "commit", "-q", "-m", "init"]);
  return dir;
}

/** 只有 package.json 的「空」仓库：用于验证骨架生成。 */
async function makeBareRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "opc-bare-"));
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "bare-app", version: "0.1.0", scripts: { test: "node --test" } }, null, 2));
  await writeFile(join(dir, "README.md"), "# bare-app\n\n空仓库夹具。\n");
  await exec("git", ["init", "-q", "-b", "main", dir]);
  await exec("git", ["-C", dir, "-c", "user.name=fixture", "-c", "user.email=fixture@example.com", "add", "-A"]);
  await exec("git", ["-C", dir, "-c", "user.name=fixture", "-c", "user.email=fixture@example.com", "commit", "-q", "-m", "init"]);
  return dir;
}

before(async () => {
  pool = makePool();
  workspaceRoot = await mkdtemp(join(tmpdir(), "opc-autopilot-ws-"));
  process.env.OPC_WORKSPACE_ROOT = workspaceRoot;
  fixtureRepo = await makeFixtureRepo();

  const audit = new AuditService(pool, { schemaVersion: "1" });
  const archiveDir = await mkdtemp(join(tmpdir(), "opc-autopilot-"));
  const scheduler = new Scheduler(pool, audit, { archiveDir });
  for (const task of defaultTasks()) scheduler.register(task);
  const software = new ProjectSoftwareService(pool, audit);
  const autopilot = new ProjectAutopilotService(pool, audit);
  const intel = new IntelPipelineService(pool);
  const admin = new AdminService(pool, audit, software, intel, autopilot);
  const ctx: ApiContext = {
    pool,
    audit,
    views: new ViewService(pool, audit),
    tokens: new TokenService(pool, audit),
    conflicts: new ConflictService(pool, audit),
    registry: new WorkflowRegistry(pool, audit),
    runner: new WorkflowRunner(pool, audit),
    verifier: new Verifier(pool, audit),
    scheduler,
    web: {
      ingest: new IngestService(pool, audit),
      session: new SessionGrantService(pool, audit),
      memory: new MemoryService(pool, audit),
      radar: new RadarService(pool),
      dashboard: new DashboardService(pool),
    },
    employees: new EmployeePackageService(pool, audit, { hubVersion: "0.2.1" }),
    software,
    admin,
    archiveDir,
    version: "0.1.0",
  };
  server = await startApiServer(ctx, 0, "127.0.0.1");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await resetDb(pool);
  // 只播种公司默认测试服务器：部署计划应复用它，生产目标因无公网服务器进入裁决队列
  await pool.query(
    `INSERT INTO ref.shared_resource (kind, code, name, endpoint, access_method, default_account, credential_ref, os, is_default, status)
     VALUES ('test_server', 'test-debian52', '测试服务器 debian52', '192.168.1.52', 'ssh', 'canetwork', 'env:OPC_DEFAULT_SSH_PASSWORD', 'debian', true, 'active')`,
  );
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

test("TC-AUTO-001 新建项目填写版本库：自动检出并回填档案", async () => {
  const created = await call("POST", "/api/v1/admin/projects", {
    name: "自动化生产项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}`, branch: "main" },
  });
  assert.equal(created.status, 201);
  const projectId = created.json.data.id;
  assert.equal(created.json.data.autopilot.checkout.status, "ok");
  assert.match(created.json.data.autopilot.checkout.commit, /^[0-9a-f]{40}$/);
  assert.equal(created.json.data.autopilot.checkout.files > 0, true);

  const summary = await call("GET", `/api/v1/admin/projects/${projectId}/autopilot`);
  assert.equal(summary.status, 200);
  assert.equal(summary.json.data.profile.tech_stack.primaryLanguage, "javascript");
  assert.equal(summary.json.data.profile.tech_stack.frameworks.includes("express"), true);
  assert.equal(summary.json.data.profile.software_profile.commit.length, 40);
  assert.equal(summary.json.data.scan.status, "ok");
  assert.equal(summary.json.data.pendingDecisions >= 2, true);
});

test("TC-AUTO-002 自动生成开发/测试/部署三份计划与测试基线", async () => {
  const created = await call("POST", "/api/v1/admin/projects", {
    name: "计划生成项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}` },
  });
  const projectId = created.json.data.id;

  const plans = await call("GET", `/api/v1/admin/projects/${projectId}/plans`);
  assert.equal(plans.status, 200);
  const kinds = plans.json.data.items.map((item: any) => item.plan_kind).sort();
  assert.deepEqual(kinds, ["deploy", "dev", "test"]);

  const milestones = await pool.query("SELECT name FROM biz.project_milestone WHERE project_id = $1 ORDER BY id", [projectId]);
  assert.equal(milestones.rows.length, 5);

  const testPlans = await pool.query("SELECT id, status FROM biz.test_plan WHERE project_id = $1", [projectId]);
  assert.equal(testPlans.rows.length, 1);
  assert.equal(testPlans.rows[0].status, "draft");
  const cases = await pool.query("SELECT case_code FROM biz.test_case WHERE project_id = $1 ORDER BY case_code", [projectId]);
  assert.deepEqual(cases.rows.map((row: any) => row.case_code), ["TC-AUTO-001", "TC-AUTO-002", "TC-AUTO-003"]);

  const envs = await pool.query("SELECT env_type, host, ssh_user FROM ref.deploy_environment WHERE project_id = $1", [projectId]);
  assert.equal(envs.rows.length, 1);
  assert.equal(envs.rows[0].env_type, "test");
  assert.equal(envs.rows[0].ssh_user, "canetwork");
});

test("TC-AUTO-003 仅裁决项入队，老板裁决后关闭", async () => {
  const created = await call("POST", "/api/v1/admin/projects", {
    name: "裁决项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}` },
  });
  const projectId = created.json.data.id;

  const pending = await call("GET", `/api/v1/admin/projects/${projectId}/decisions?status=pending`);
  assert.equal(pending.status, 200);
  const topics = pending.json.data.items.map((item: any) => item.topic).sort();
  // 无 LICENSE、无 CI、无公网服务器、未配置测试环境部署命令、生成了骨架分支 → 五条裁决
  assert.deepEqual(topics, ["ci", "deploy_executor", "deploy_target", "license", "scaffold_review"]);
  assert.equal(pending.json.data.items.every((item: any) => item.status === "pending"), true);

  const target = pending.json.data.items.find((item: any) => item.topic === "license");
  const decided = await call("POST", `/api/v1/admin/projects/${projectId}/decisions/${target.id}/decide`, { decision: "商用专有", decidedBy: "老板" });
  assert.equal(decided.status, 200);
  assert.equal(decided.json.data.status, "decided");

  const again = await call("POST", `/api/v1/admin/projects/${projectId}/decisions/${target.id}/decide`, { decision: "开源许可" });
  assert.equal(again.status, 404);
  assert.equal(again.json.errorCode, "ERR-AUTO-004");
});

test("TC-AUTO-004 非法地址与非仓库路径被拒且留失败检出记录", async () => {
  const badUrl = await call("POST", "/api/v1/admin/projects", {
    name: "非法地址项目",
    stage: "planning",
    repository: { url: "ftp://example.com/repo.git" },
  });
  assert.equal(badUrl.status, 400);
  assert.equal(badUrl.json.errorCode, "ERR-AUTO-001");

  const missing = await call("POST", "/api/v1/admin/projects", {
    name: "不存在仓库项目",
    stage: "planning",
    repository: { url: `file://${join(workspaceRoot, "nope")}` },
  });
  assert.equal(missing.status, 502);
  assert.equal(missing.json.errorCode, "ERR-AUTO-002");
  const failed = await pool.query("SELECT status, error FROM ref.project_checkout WHERE status = 'failed' ORDER BY id DESC LIMIT 1");
  assert.equal(failed.rows.length, 1);
  assert.match(failed.rows[0].error, /检出失败/);
});

test("TC-AUTO-005 自动生成代码骨架并提交本地分支", async () => {
  const bare = await makeBareRepo();
  const created = await call("POST", "/api/v1/admin/projects", {
    name: "骨架生成项目",
    stage: "planning",
    repository: { url: `file://${bare}` },
    autopilotOptions: { pipeline: false, deployTest: false },
  });
  assert.equal(created.status, 201);
  const scaffold = created.json.data.autopilot.scaffold;
  assert.equal(scaffold.status, "committed");
  assert.match(scaffold.branch, /^opc\/autopilot-/);
  const createdFiles = scaffold.files.created.sort();
  assert.deepEqual(createdFiles, [".gitignore", "Dockerfile", "src/index.js", "test/smoke.test.js"]);

  const rows = await pool.query("SELECT status, branch, files FROM stat.project_scaffold WHERE project_id = $1", [created.json.data.id]);
  assert.equal(rows.rows.length, 1);
  assert.equal(rows.rows[0].status, "committed");
  const branch = await pool.query("SELECT name FROM ref.code_repository WHERE project_id = $1", [created.json.data.id]);
  assert.equal(branch.rows.length, 1);
});

test("TC-AUTO-006 自动跑测试流水线并记录逐阶段结果", async () => {
  const created = await call("POST", "/api/v1/admin/projects", {
    name: "流水线项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}` },
    autopilotOptions: { scaffold: false, deployTest: false },
  });
  assert.equal(created.status, 201);
  const pipeline = created.json.data.autopilot.pipeline;
  assert.equal(pipeline.status, "ok");
  assert.equal(pipeline.runs.length >= 1, true);
  assert.equal(pipeline.runs.every((run: any) => run.status === "ok"), true);
  assert.equal(pipeline.runs.some((run: any) => run.stage === "test"), true);

  const rows = await pool.query("SELECT stage, status, exit_code FROM stat.project_pipeline_run WHERE project_id = $1 ORDER BY id", [created.json.data.id]);
  assert.equal(rows.rows.some((row: any) => row.stage === "test" && row.status === "ok" && row.exit_code === 0), true);
});

test("TC-AUTO-007 自动发布测试环境：有命令则执行，无命令转裁决", async () => {
  process.env.OPC_TEST_DEPLOY_CMD = "node -e \"process.exit(0)\"";
  try {
    const created = await call("POST", "/api/v1/admin/projects", {
      name: "自动发布项目",
      stage: "planning",
      repository: { url: `file://${fixtureRepo}` },
      autopilotOptions: { scaffold: false, pipeline: false },
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.data.autopilot.deploy.status, "ok");
    const releases = await pool.query("SELECT status, executed_at FROM biz.release_order WHERE project_id = $1", [created.json.data.id]);
    assert.equal(releases.rows.length, 1);
    assert.equal(releases.rows[0].status, "approved");
    assert.notEqual(releases.rows[0].executed_at, null);
  } finally {
    delete process.env.OPC_TEST_DEPLOY_CMD;
  }

  const manual = await call("POST", "/api/v1/admin/projects", {
    name: "未配置发布命令项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}` },
    autopilotOptions: { scaffold: false, pipeline: false },
  });
  assert.equal(manual.status, 201);
  assert.equal(manual.json.data.autopilot.deploy.status, "pending");
  const decisions = await call("GET", `/api/v1/admin/projects/${manual.json.data.id}/decisions?status=pending`);
  assert.equal(decisions.json.data.items.some((item: any) => item.topic === "deploy_executor"), true);
});

test("TC-AUTO-008 已建项目也能接入自动驾驶", async () => {
  const created = await call("POST", "/api/v1/admin/projects", { name: "已建项目接入", stage: "execution" });
  assert.equal(created.status, 201);
  const projectId = created.json.data.id;
  assert.equal(created.json.data.autopilot, undefined);

  const ran = await call("POST", `/api/v1/admin/projects/${projectId}/autopilot`, {
    repository: { url: `file://${fixtureRepo}` },
    options: { scaffold: false, pipeline: false, deployTest: false },
  });
  assert.equal(ran.status, 201);
  assert.equal(ran.json.data.checkout.status, "ok");
  assert.equal(ran.json.data.scan.languages.javascript >= 1, true);

  const summary = await call("GET", `/api/v1/admin/projects/${projectId}/autopilot`);
  assert.equal(summary.status, 200);
  assert.equal(summary.json.data.profile.tech_stack.primaryLanguage, "javascript");
  assert.equal(summary.json.data.plans.length, 3);
  assert.equal(summary.json.data.checkout.status, "ok");
});

test("TC-AUTO-009 重复执行幂等：不重复建版本库/里程碑/测试计划/环境/裁决，计划版本递增", async () => {
  const created = await call("POST", "/api/v1/admin/projects", { name: "重复执行项目", stage: "planning" });
  const projectId = created.json.data.id;
  const body = { repository: { url: `file://${fixtureRepo}` }, options: { scaffold: false, pipeline: false, deployTest: false } };

  const first = await call("POST", `/api/v1/admin/projects/${projectId}/autopilot`, body);
  assert.equal(first.status, 201);
  assert.equal(first.json.data.repository.reused, false);
  const second = await call("POST", `/api/v1/admin/projects/${projectId}/autopilot`, body);
  assert.equal(second.status, 201);
  assert.equal(second.json.data.repository.reused, true);

  const repos = await pool.query("SELECT id FROM ref.code_repository WHERE project_id = $1", [projectId]);
  assert.equal(repos.rows.length, 1);
  const milestones = await pool.query("SELECT id FROM biz.project_milestone WHERE project_id = $1", [projectId]);
  assert.equal(milestones.rows.length, 5);
  const testPlans = await pool.query("SELECT id FROM biz.test_plan WHERE project_id = $1", [projectId]);
  assert.equal(testPlans.rows.length, 1);
  const cases = await pool.query("SELECT case_code FROM biz.test_case WHERE project_id = $1", [projectId]);
  assert.equal(cases.rows.length, 3);
  const envs = await pool.query("SELECT id FROM ref.deploy_environment WHERE project_id = $1 AND env_type = 'test'", [projectId]);
  assert.equal(envs.rows.length, 1);

  const plans = await pool.query("SELECT plan_kind, version FROM stat.project_plan WHERE project_id = $1 ORDER BY plan_kind, version", [projectId]);
  assert.deepEqual(plans.rows, [
    { plan_kind: "deploy", version: 1 },
    { plan_kind: "deploy", version: 2 },
    { plan_kind: "dev", version: 1 },
    { plan_kind: "dev", version: 2 },
    { plan_kind: "test", version: 1 },
    { plan_kind: "test", version: 2 },
  ]);

  const decisions = await pool.query<{ topic: string }>("SELECT topic FROM stat.project_decision WHERE project_id = $1", [projectId]);
  const topics = decisions.rows.map((row) => row.topic);
  assert.equal(new Set(topics).size, topics.length);
});

/** SVN 桩：模拟自动化用到的 svn --version / checkout / info，记录 argv/stdin 供凭据断言（真实环境需 subversion ≥1.10）。 */
async function makeSvnStub(fixture: string, revision: string, argsFile: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "opc-svn-stub-"));
  const file = join(dir, "svn");
  const script = [
    "#!/bin/sh",
    "# 测试桩：只实现本服务用到的 --version / checkout / info --show-item；记录 checkout 的 argv 与 stdin",
    'if [ "$1" = "--version" ]; then echo "1.14.24"; exit 0; fi',
    'if [ "$1" = "checkout" ]; then',
    `  echo "$@" > "${argsFile}"`,
    `  cat > "${argsFile}.stdin"`,
    "  for last; do :; done",
    `  cp -R "${fixture}/." "$last"`,
    '  mkdir -p "$last/.svn"',
    '  echo "12" > "$last/.svn/entries"',
    "  exit 0",
    "fi",
    'if [ "$1" = "info" ]; then',
    '  case "$*" in',
    `    *"--show-item revision"*) echo "${revision}"; exit 0;;`,
    '    *) echo "svn://stub/repository/trunk"; exit 0;;',
    "  esac",
    "fi",
    "exit 1",
  ].join("\n");
  await writeFile(file, `${script}\n`, { mode: 0o755 });
  await chmod(file, 0o755);
  return dir;
}

test("TC-AUTO-010 SVN 版本库检出：修订号落库、扫描跳过 .svn、档案与发布版本回填", async () => {
  const svnFixture = await mkdtemp(join(tmpdir(), "opc-svn-fixture-"));
  await mkdir(join(svnFixture, "src"), { recursive: true });
  await mkdir(join(svnFixture, "test"), { recursive: true });
  await writeFile(join(svnFixture, "package.json"), JSON.stringify({ name: "svn-app", version: "1.0.0", dependencies: { express: "^4.19.0" }, scripts: { test: "node --test" } }, null, 2));
  await writeFile(join(svnFixture, "src/index.js"), "const express = require('express');\nmodule.exports = express;\n");
  await writeFile(join(svnFixture, "test/app.test.js"), "import assert from 'node:assert';\nassert.ok(true);\n");
  await writeFile(join(svnFixture, "README.md"), "# svn-app\n\nSVN 检出夹具。\n");
  const argsDir = await mkdtemp(join(tmpdir(), "opc-svn-args-"));
  const argsFile = join(argsDir, "checkout.args");
  const stubDir = await makeSvnStub(svnFixture, "12345", argsFile);
  const originalPath = process.env.PATH;
  const originalSvnUser = process.env.OPC_SVN_USERNAME;
  const originalSvnPassword = process.env.OPC_SVN_PASSWORD;
  const originalSvnTrusted = process.env.OPC_SVN_TRUSTED_HOSTS;
  process.env.PATH = `${stubDir}:${originalPath ?? ""}`;
  process.env.OPC_SVN_USERNAME = "svnuser";
  process.env.OPC_SVN_PASSWORD = "svn-test-secret";
  process.env.OPC_SVN_TRUSTED_HOSTS = "svn.internal";
  try {
    const created = await call("POST", "/api/v1/admin/projects", {
      name: "SVN 检出项目",
      stage: "planning",
      repository: { url: "svn://svn.internal/company/repo", kind: "svn", branch: "trunk", revision: "12345" },
      autopilotOptions: { scaffold: false, pipeline: false, deployTest: true },
    });
    assert.equal(created.status, 201);
    const projectId = created.json.data.id;
    const autopilot = created.json.data.autopilot;
    assert.equal(autopilot.repository.kind, "svn");
    assert.equal(autopilot.checkout.vcs, "svn");
    assert.equal(autopilot.checkout.commit, null);
    assert.equal(autopilot.checkout.revision, "12345");
    assert.equal(autopilot.checkout.files > 0, true);

    const repo = await pool.query("SELECT kind, default_ref FROM ref.code_repository WHERE project_id = $1", [projectId]);
    assert.deepEqual(repo.rows[0], { kind: "svn", default_ref: "trunk" });
    const checkout = await pool.query("SELECT vcs_kind, branch, revision, commit_sha FROM ref.project_checkout WHERE project_id = $1 AND status = 'ok'", [projectId]);
    assert.deepEqual(checkout.rows[0], { vcs_kind: "svn", branch: "trunk", revision: "12345", commit_sha: null });

    const summary = await call("GET", `/api/v1/admin/projects/${projectId}/autopilot`);
    assert.equal(summary.status, 200);
    assert.equal(summary.json.data.checkout.vcs_kind, "svn");
    assert.equal(summary.json.data.checkout.revision, "12345");
    assert.equal(summary.json.data.checkout.commit_sha, null);
    assert.equal(summary.json.data.profile.software_profile.vcs, "svn");
    assert.equal(summary.json.data.profile.software_profile.revision, "12345");
    assert.equal(summary.json.data.profile.software_profile.commit, null);
    assert.equal(summary.json.data.profile.tech_stack.primaryLanguage, "javascript");

    // 扫描必须跳过 SVN 元数据目录
    const scanRow = await pool.query<{ structure: string[] }>("SELECT structure FROM stat.project_scan WHERE project_id = $1 ORDER BY id DESC LIMIT 1", [projectId]);
    assert.equal(scanRow.rows[0].structure.some((item) => item.includes(".svn")), false);

    // 发布版本号回退到 SVN 修订号（无部署命令 → 发布单已建、执行转裁决）
    const release = await pool.query("SELECT version, status FROM biz.release_order WHERE project_id = $1 ORDER BY id DESC LIMIT 1", [projectId]);
    assert.equal(release.rows[0].version, "12345");
    assert.equal(release.rows[0].status, "approved");
    assert.equal(autopilot.deploy.status, "pending");

    // 服务环境凭据：未填 authRef 时，仅对 OPC_SVN_TRUSTED_HOSTS 白名单主机自动使用 OPC_SVN_PASSWORD
    const svnArgs = await readFile(argsFile, "utf8");
    assert.match(svnArgs, /--username svnuser/);
    assert.match(svnArgs, /--password-from-stdin/);
    assert.match(svnArgs, /--revision 12345/);
    assert.equal((await readFile(`${argsFile}.stdin`, "utf8")).trim(), "svn-test-secret");

    // 白名单外主机（含任意 svn URL）不自动送出口令
    const untrusted = await call("POST", "/api/v1/admin/projects", {
      name: "SVN 非受信主机",
      stage: "planning",
      repository: { url: "svn://untrusted.example/company/repo", kind: "svn" },
      autopilotOptions: { scaffold: false, pipeline: false, deployTest: false },
    });
    assert.equal(untrusted.status, 201);
    const untrustedArgs = await readFile(argsFile, "utf8");
    assert.equal(untrustedArgs.includes("--username"), false);
    assert.equal(untrustedArgs.includes("--password-from-stdin"), false);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalSvnUser === undefined) delete process.env.OPC_SVN_USERNAME;
    else process.env.OPC_SVN_USERNAME = originalSvnUser;
    if (originalSvnPassword === undefined) delete process.env.OPC_SVN_PASSWORD;
    else process.env.OPC_SVN_PASSWORD = originalSvnPassword;
    if (originalSvnTrusted === undefined) delete process.env.OPC_SVN_TRUSTED_HOSTS;
    else process.env.OPC_SVN_TRUSTED_HOSTS = originalSvnTrusted;
    await rm(argsFile, { force: true });
    await rm(`${argsFile}.stdin`, { force: true });
  }
});

test("TC-AUTO-011 svn 客户端缺失：502 明确提示并登记 svn_client 裁决", async () => {
  const isolatedPath = await mkdtemp(join(tmpdir(), "opc-empty-path-"));
  const originalPath = process.env.PATH;
  process.env.PATH = isolatedPath;
  try {
    const created = await call("POST", "/api/v1/admin/projects", {
      name: "SVN 缺客户端项目",
      stage: "planning",
      repository: { url: "svn://svn.internal/company/repo", kind: "svn" },
      autopilotOptions: { scaffold: false, pipeline: false, deployTest: false },
    });
    assert.equal(created.status, 502);
    assert.equal(created.json.errorCode, "ERR-AUTO-002");
    assert.match(created.json.message, /svn/);
    assert.match(created.json.message, /subversion/);

    const project = await pool.query<{ id: string }>("SELECT id FROM biz.project WHERE name = $1 ORDER BY id DESC LIMIT 1", ["SVN 缺客户端项目"]);
    assert.equal(project.rows.length, 1);
    const projectId = project.rows[0].id;
    const failed = await pool.query("SELECT vcs_kind, status, error FROM ref.project_checkout WHERE project_id = $1 ORDER BY id DESC LIMIT 1", [projectId]);
    assert.equal(failed.rows[0].status, "failed");
    assert.equal(failed.rows[0].vcs_kind, "svn");
    assert.match(failed.rows[0].error, /svn/);

    const decisions = await pool.query("SELECT topic, risk_level, status FROM stat.project_decision WHERE project_id = $1 AND topic = 'svn_client'", [projectId]);
    assert.equal(decisions.rows.length, 1);
    assert.equal(decisions.rows[0].status, "pending");
    assert.equal(decisions.rows[0].risk_level, "high");
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test("TC-AUTO-012 项目描述从版本库 README/清单抽取，人工描述不被覆盖", async () => {
  const created = await call("POST", "/api/v1/admin/projects", {
    name: "描述抽取项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}` },
    autopilotOptions: { scaffold: false, pipeline: false, deployTest: false },
  });
  assert.equal(created.status, 201);
  const projectId = created.json.data.id;
  assert.match(created.json.data.autopilot.scan.description, /自动检出夹具/);

  const summary = await call("GET", `/api/v1/admin/projects/${projectId}/autopilot`);
  assert.equal(summary.status, 200);
  assert.match(summary.json.data.description, /自动检出夹具/);
  assert.equal(summary.json.data.descriptionSource, "README.md");
  assert.match(summary.json.data.profile.software_profile.description, /自动检出夹具/);
  assert.equal(summary.json.data.project.name, "描述抽取项目");
  assert.match(summary.json.data.roadmap.plans[0].content.description, /自动检出夹具/);

  const stored = await pool.query<{ description: string }>("SELECT description FROM biz.project WHERE id = $1", [projectId]);
  assert.match(stored.rows[0].description, /自动检出夹具/);

  // 人工编辑过的描述优先：再次检出只更新克隆档案里的抽取结果
  const manual = await call("POST", "/api/v1/admin/projects", { name: "人工描述项目", stage: "planning" });
  const manualId = manual.json.data.id;
  const updated = await call("PUT", `/api/v1/admin/projects/${manualId}`, { name: "人工描述项目", stage: "planning", description: "人工描述优先" });
  assert.equal(updated.status, 200);
  const ran = await call("POST", `/api/v1/admin/projects/${manualId}/autopilot`, {
    repository: { url: `file://${fixtureRepo}` },
    options: { scaffold: false, pipeline: false, deployTest: false },
  });
  assert.equal(ran.status, 201);
  const again = await call("GET", `/api/v1/admin/projects/${manualId}/autopilot`);
  assert.equal(again.json.data.description, "人工描述优先");
  assert.match(again.json.data.profile.software_profile.description, /自动检出夹具/);
});

test("TC-AUTO-013 执行记录：一次执行落库，阶段进度完整，状态为待裁决", async () => {
  const created = await call("POST", "/api/v1/admin/projects", {
    name: "执行记录项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}` },
    autopilotOptions: { scaffold: false, pipeline: false, deployTest: false },
  });
  assert.equal(created.status, 201);
  const projectId = created.json.data.id;

  const summary = await call("GET", `/api/v1/admin/projects/${projectId}/autopilot`);
  assert.equal(summary.status, 200);
  const data = summary.json.data;
  assert.equal(data.status, "waiting_decision");
  assert.equal(data.statusLabel, "待裁决");
  assert.equal(data.currentRun, null);
  assert.equal(data.runs.length, 1);
  const run = data.runs[0];
  assert.equal(run.status, "ok");
  assert.equal(run.trigger, "manual");
  assert.equal(run.steps.length, 10);
  assert.deepEqual(run.steps.map((step: any) => step.stage), ["register", "checkout", "scan", "profile", "scaffold", "pipeline", "plans", "deploy", "decisions", "done"]);
  assert.equal(run.steps.every((step: any) => ["ok", "skipped"].includes(step.status)), true);
  assert.equal(run.steps[run.steps.length - 1].status, "ok");
  assert.equal(typeof run.durationMs, "number");
  assert.equal(run.error, null);
  assert.equal(run.checkoutId !== null, true);

  const rows = await pool.query("SELECT status, trigger, stage, stage_label FROM stat.project_autopilot_run WHERE project_id = $1", [projectId]);
  assert.equal(rows.rows.length, 1);
  assert.deepEqual(rows.rows[0], { status: "ok", trigger: "manual", stage: "done", stage_label: "完成" });

  const list = await call("GET", "/api/v1/admin/autopilot/projects?archived=active");
  assert.equal(list.status, 200);
  const item = list.json.data.items.find((entry: any) => String(entry.id) === String(projectId));
  assert.equal(item.status, "waiting_decision");
  assert.equal(item.lastRun.id, run.id);
  assert.equal(item.planCount, 3);
  assert.equal(item.pendingDecisions >= 1, true);
});

test("TC-AUTO-014 计划路线图：三份计划内容基于检出项目内容生成", async () => {
  const created = await call("POST", "/api/v1/admin/projects", {
    name: "路线图项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}` },
    autopilotOptions: { scaffold: false, pipeline: false, deployTest: false },
  });
  const projectId = created.json.data.id;
  const summary = await call("GET", `/api/v1/admin/projects/${projectId}/autopilot`);
  const data = summary.json.data;
  const roadmap = data.roadmap;
  assert.equal(typeof roadmap.weeks, "number");
  assert.equal(roadmap.phases.length, 5);
  assert.equal(roadmap.plans.length, 3);
  assert.equal(roadmap.milestones.length, 5);
  assert.match(roadmap.startDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(roadmap.endDate, /^\d{4}-\d{2}-\d{2}$/);

  const dev = roadmap.plans.find((plan: any) => plan.planKind === "dev");
  assert.equal(dev.content.modules.some((module: any) => module.name === "src"), true);
  assert.equal(dev.content.modules.some((module: any) => module.name === "test"), true);
  assert.equal(dev.content.workBreakdown.some((item: string) => item.includes("src")), true);
  assert.equal(dev.content.risks.some((risk: string) => risk.includes("LICENSE")), true);

  const testPlan = roadmap.plans.find((plan: any) => plan.planKind === "test");
  assert.equal(testPlan.content.testFiles.includes("test/app.test.js"), true);
  assert.equal(testPlan.content.focusAreas.includes("src"), true);
  assert.equal(testPlan.content.caseDetails.length, 3);
  assert.equal(testPlan.content.suggestedCases.some((item: any) => item.title.includes("src")), true);

  const deployPlan = roadmap.plans.find((plan: any) => plan.planKind === "deploy");
  assert.equal(deployPlan.content.runtime.docker, "Dockerfile");
  assert.equal(deployPlan.content.steps[0].includes("镜像"), true);

  // 计划内容同时出现在 /plans 接口（兼容旧消费方）
  const plans = await call("GET", `/api/v1/admin/projects/${projectId}/plans`);
  const devRow = plans.json.data.items.find((item: any) => item.plan_kind === "dev");
  assert.equal(devRow.content.modules.some((module: any) => module.name === "src"), true);
});

test("TC-AUTO-015 归档/恢复：只改标记，列表按 active/archived/all 过滤", async () => {
  const created = await call("POST", "/api/v1/admin/projects", {
    name: "归档项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}` },
    autopilotOptions: { scaffold: false, pipeline: false, deployTest: false },
  });
  const projectId = created.json.data.id;

  const archived = await call("POST", `/api/v1/admin/projects/${projectId}/archive`, { reason: "验收归档" });
  assert.equal(archived.status, 200);
  assert.notEqual(archived.json.data.archivedAt, null);
  assert.equal(archived.json.data.archiveReason, "验收归档");

  const activeList = await call("GET", "/api/v1/admin/autopilot/projects?archived=active");
  assert.equal(activeList.json.data.items.some((item: any) => String(item.id) === String(projectId)), false);
  assert.equal(activeList.json.data.counts.archived >= 1, true);

  const archivedList = await call("GET", "/api/v1/admin/autopilot/projects?archived=archived");
  const archivedItem = archivedList.json.data.items.find((item: any) => String(item.id) === String(projectId));
  assert.equal(archivedItem.status, "archived");
  assert.equal(archivedItem.statusLabel, "已归档");
  assert.equal(archivedItem.archiveReason, "验收归档");

  const allList = await call("GET", "/api/v1/admin/autopilot/projects?archived=all");
  assert.equal(allList.json.data.items.some((item: any) => String(item.id) === String(projectId)), true);

  // 归档不删执行记录与计划
  const runs = await pool.query("SELECT id FROM stat.project_autopilot_run WHERE project_id = $1", [projectId]);
  assert.equal(runs.rows.length, 1);
  const plans = await pool.query("SELECT id FROM stat.project_plan WHERE project_id = $1", [projectId]);
  assert.equal(plans.rows.length, 3);

  const summary = await call("GET", `/api/v1/admin/projects/${projectId}/autopilot`);
  assert.equal(summary.json.data.status, "archived");

  const restored = await call("POST", `/api/v1/admin/projects/${projectId}/unarchive`);
  assert.equal(restored.status, 200);
  assert.equal(restored.json.data.archivedAt, null);
  const restoredList = await call("GET", "/api/v1/admin/autopilot/projects?archived=active");
  assert.equal(restoredList.json.data.items.some((item: any) => String(item.id) === String(projectId)), true);
});

test("TC-AUTO-016 同项目并发执行被拒：已有 running 记录时返回 409", async () => {
  const created = await call("POST", "/api/v1/admin/projects", { name: "并发项目", stage: "planning" });
  const projectId = created.json.data.id;
  await pool.query(
    "INSERT INTO stat.project_autopilot_run (project_id, trigger, status, stage, stage_label, steps) VALUES ($1,'manual','running','checkout','检出','[]'::jsonb)",
    [projectId],
  );
  const ran = await call("POST", `/api/v1/admin/projects/${projectId}/autopilot`, {
    repository: { url: `file://${fixtureRepo}` },
    options: { scaffold: false, pipeline: false, deployTest: false },
  });
  assert.equal(ran.status, 409);
  assert.equal(ran.json.errorCode, "ERR-AUTO-001");
  assert.match(ran.json.message, /正在执行/);
  await pool.query("UPDATE stat.project_autopilot_run SET status = 'failed' WHERE project_id = $1", [projectId]);
});

test("TC-AUTO-017 计划自动推进：按计划生成范围与验收、架构说明", async () => {
  const created = await call("POST", "/api/v1/admin/projects", {
    name: "计划推进项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}` },
    autopilotOptions: { scaffold: false, pipeline: false, deployTest: false },
  });
  const projectId = created.json.data.id;
  const audit = new AuditService(pool, { schemaVersion: "1" });
  const autopilot = new ProjectAutopilotService(pool, audit);
  const first = await autopilot.advancePlan(projectId);
  assert.equal(first.advanced, 1);
  assert.equal(first.task, "freeze");
  const second = await autopilot.advancePlan(projectId);
  assert.equal(second.task, "design");

  const checkout = await pool.query("SELECT workspace_path FROM ref.project_checkout WHERE project_id = $1 ORDER BY id DESC LIMIT 1", [projectId]);
  const dir = String(checkout.rows[0].workspace_path);
  const scope = await readFile(join(dir, "docs/autopilot/scope.md"), "utf8");
  assert.match(scope, /范围与验收/);
  assert.match(scope, /生产发布需老板审批/);
  const architecture = await readFile(join(dir, "docs/autopilot/architecture.md"), "utf8");
  assert.match(architecture, /架构说明/);
  assert.match(architecture, /主语言：javascript/);

  const summary = await call("GET", `/api/v1/admin/projects/${projectId}/autopilot`);
  const execution = summary.json.data.planExecution;
  assert.equal(execution.tasks.filter((task: any) => task.status === "ok").length, 2);
  assert.equal(execution.percent, 40);
  const runs = await pool.query("SELECT trigger, status FROM stat.project_autopilot_run WHERE project_id = $1 AND trigger = 'plan'", [projectId]);
  assert.equal(runs.rows.length, 1);
  assert.equal(runs.rows[0].status, "running");
  const planRow = await pool.query("SELECT status FROM stat.project_plan WHERE project_id = $1 AND plan_kind = 'dev' ORDER BY version DESC LIMIT 1", [projectId]);
  assert.equal(planRow.rows[0].status, "active");
  assert.equal(execution.tasks.filter((task: any) => task.status === "pending").length, 3);
});

test("TC-AUTO-018 编码 agent 补齐实现、流水线通过、发布测试环境后完成", async () => {
  const created = await call("POST", "/api/v1/admin/projects", {
    name: "自动完成项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}` },
    autopilotOptions: { scaffold: false, pipeline: false, deployTest: false },
  });
  const projectId = created.json.data.id;
  const audit = new AuditService(pool, { schemaVersion: "1" });
  let polls = 0;
  const agents = {
    ensureCodingAgent: async () => ({ agentId: "a-fake" }),
    dispatchCoding: async () => ({ runId: "run-fake-1" }),
    codingResult: async () => {
      polls += 1;
      return polls === 1
        ? { status: "running", head: "", artifact: "" }
        : { status: "done", head: "已完成：补齐入口", artifact: "已完成：补齐入口\n\n- src/index.js" };
    },
    cancelCoding: async () => undefined,
  };
  const autopilot = new ProjectAutopilotService(pool, audit, undefined, agents);
  await autopilot.advancePlan(projectId);
  await autopilot.advancePlan(projectId);
  const build = await autopilot.advancePlan(projectId);
  assert.equal(build.waiting, true);
  assert.equal(build.task, "build");
  const pollWaiting = await autopilot.advancePlan(projectId);
  assert.equal(pollWaiting.waiting, true);
  const pollDone = await autopilot.advancePlan(projectId);
  assert.equal(pollDone.agentReclaimed, true);
  assert.equal(pollDone.nextTask, "verify");
  const verified = await autopilot.advancePlan(projectId);
  assert.equal(verified.task, "verify");
  assert.equal(verified.nextTask, "release");
  const blocked = await autopilot.advancePlan(projectId);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.blockTopic, "deploy_executor");

  process.env.OPC_TEST_DEPLOY_CMD = "node -e \"process.exit(0)\"";
  try {
    const done = await autopilot.advancePlan(projectId);
    assert.equal(done.completed, true);
  } finally {
    delete process.env.OPC_TEST_DEPLOY_CMD;
  }

  const summary = await call("GET", `/api/v1/admin/projects/${projectId}/autopilot`);
  const execution = summary.json.data.planExecution;
  assert.equal(execution.completed, true);
  assert.equal(execution.percent, 100);
  const projectRow = await pool.query("SELECT progress FROM biz.project WHERE id = $1", [projectId]);
  assert.equal(projectRow.rows[0].progress, 100);
  const milestones = await pool.query("SELECT status FROM biz.project_milestone WHERE project_id = $1", [projectId]);
  assert.equal(milestones.rows.every((row: any) => row.status === "achieved"), true);
  const decisions = await call("GET", `/api/v1/admin/projects/${projectId}/decisions?status=pending`);
  assert.equal(decisions.json.data.items.some((item: any) => item.topic === "production_release"), true);
  const checkout = await pool.query("SELECT workspace_path FROM ref.project_checkout WHERE project_id = $1 ORDER BY id DESC LIMIT 1", [projectId]);
  const dir = String(checkout.rows[0].workspace_path);
  const report = await readFile(join(dir, "docs/autopilot/test-report.md"), "utf8");
  assert.match(report, /流水线结论：ok/);
  const release = await readFile(join(dir, "docs/autopilot/release.md"), "utf8");
  assert.match(release, /测试环境发布状态：ok/);
});

test("TC-AUTO-027 编码 agent 超时但产物完整：按完成回收；无产物仍转裁决", async () => {
  // 场景一：run 状态 timeout（长构建拖过时限被取消），但 result 已写完整结论 → 不得误报「未能完成」
  const createdA = await call("POST", "/api/v1/admin/projects", {
    name: "超时但已完成项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}` },
    autopilotOptions: { scaffold: false, pipeline: false, deployTest: false },
  });
  const projectIdA = createdA.json.data.id;
  const audit = new AuditService(pool, { schemaVersion: "1" });
  let pollsA = 0;
  const agentsA = {
    ensureCodingAgent: async () => ({ agentId: "a-fake" }),
    dispatchCoding: async () => ({ runId: "run-fake-timeout" }),
    codingResult: async () => {
      pollsA += 1;
      return pollsA === 1
        ? { status: "running", head: "", artifact: "" }
        : { status: "timeout", head: "结论：补齐 provider CRUD，415 项测试 0 失败", artifact: "结论：补齐 provider CRUD，415 项测试 0 失败\n\n- src/main/java/Provider.java" };
    },
    cancelCoding: async () => undefined,
  };
  const autopilotA = new ProjectAutopilotService(pool, audit, undefined, agentsA);
  await autopilotA.advancePlan(projectIdA);
  await autopilotA.advancePlan(projectIdA);
  const buildA = await autopilotA.advancePlan(projectIdA);
  assert.equal(buildA.waiting, true);
  await autopilotA.advancePlan(projectIdA);
  const reclaimed = await autopilotA.advancePlan(projectIdA);
  assert.equal(reclaimed.agentReclaimed, true, "timeout 状态 + 完整产物应按完成回收");
  assert.equal(reclaimed.nextTask, "verify");
  const decisionsA = await call("GET", `/api/v1/admin/projects/${projectIdA}/decisions?status=pending`);
  assert.equal(decisionsA.json.data.items.some((item: any) => item.topic === "coding_agent"), false, "不应产生 coding_agent 裁决");

  // 场景二：run 状态 timeout 且无产物 → 仍判未完成，转裁决
  const createdB = await call("POST", "/api/v1/admin/projects", {
    name: "超时无产物项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}` },
    autopilotOptions: { scaffold: false, pipeline: false, deployTest: false },
  });
  const projectIdB = createdB.json.data.id;
  const agentsB = {
    ensureCodingAgent: async () => ({ agentId: "a-fake" }),
    dispatchCoding: async () => ({ runId: "run-fake-empty" }),
    codingResult: async () => ({ status: "timeout", head: "", artifact: "" }),
    cancelCoding: async () => undefined,
  };
  const autopilotB = new ProjectAutopilotService(pool, new AuditService(pool, { schemaVersion: "1" }), undefined, agentsB);
  let blockedB: any = null;
  for (let i = 0; i < 6 && blockedB === null; i += 1) {
    const step = await autopilotB.advancePlan(projectIdB);
    if (step.blocked === true && step.blockTopic === "coding_agent") blockedB = step;
  }
  assert.ok(blockedB !== null, "timeout 且无产物应阻塞转裁决");
});

test("TC-AUTO-020 发布裁决「内置执行器」：老板拍板后自动 rsync 发布并继续完成", async () => {
  const deployRoot = await mkdtemp(join(tmpdir(), "opc-deploy-root-"));
  process.env.OPC_DEPLOY_ROOT = deployRoot;
  try {
    const created = await call("POST", "/api/v1/admin/projects", {
      name: "内置执行器发布项目",
      stage: "planning",
      repository: { url: `file://${fixtureRepo}` },
      autopilotOptions: { scaffold: false, pipeline: false, deployTest: false },
    });
    const projectId = created.json.data.id;
    const audit = new AuditService(pool, { schemaVersion: "1" });
    const agents = {
      ensureCodingAgent: async () => ({ agentId: "a-fake" }),
      dispatchCoding: async () => ({ runId: "run-fake-1" }),
      codingResult: async () => ({ status: "done", head: "已完成：补齐入口", artifact: "已完成：补齐入口\n\n- src/index.js" }),
      cancelCoding: async () => undefined,
    };
    const autopilot = new ProjectAutopilotService(pool, audit, undefined, agents);
    // 推进到 release：未配置命令 → 阻塞转裁决（带可执行选项）
    let blocked: any = null;
    for (let i = 0; i < 8 && blocked === null; i += 1) {
      const step = await autopilot.advancePlan(projectId);
      if (step.blocked === true && step.blockTopic === "deploy_executor") blocked = step;
    }
    assert.ok(blocked !== null, "应阻塞在 deploy_executor");
    const pending = await call("GET", `/api/v1/admin/projects/${projectId}/decisions?status=pending`);
    const decision = pending.json.data.items.find((item: any) => item.topic === "deploy_executor");
    assert.ok(decision !== undefined);
    // 裁决项必须给出可执行方案（内置执行器为推荐项）
    assert.ok(JSON.stringify(decision.options).includes("内置执行器"), "裁决应包含内置执行器选项");
    // 老板拍板「内置执行器」→ 下一轮自动推进即自动发布（本机 rsync 到 OPC_DEPLOY_ROOT）
    await call("POST", `/api/v1/admin/projects/${projectId}/decisions/${decision.id}/decide`, { decision: "内置执行器（推荐）：rsync 制品到测试服务器", decidedBy: "老板" });
    let done: any = null;
    for (let i = 0; i < 8 && done === null; i += 1) {
      const step = await autopilot.advancePlan(projectId);
      if (step.completed === true) done = step;
    }
    assert.ok(done !== null, "裁决内置执行器后应能完成计划");
    const runs = await pool.query("SELECT status, command FROM stat.project_deploy_run WHERE project_id = $1 ORDER BY id DESC LIMIT 1", [projectId]);
    assert.equal(runs.rows[0].status, "ok");
    assert.equal(runs.rows[0].command, "builtin:builtin");
    // 制品已同步到发布目录（fixture 无 opc-deploy.sh → 仅同步）
    const synced = await pool.query("SELECT version FROM biz.release_order WHERE project_id = $1 ORDER BY id DESC LIMIT 1", [projectId]);
    const version = String(synced.rows[0].version).replace(/[^A-Za-z0-9._-]/g, "_");
    const pkg = await readFile(join(deployRoot, `opc-deploy/project-${projectId}/v-${version}`, "package.json"), "utf8");
    assert.match(pkg, /fixture-app/);
  } finally {
    delete process.env.OPC_DEPLOY_ROOT;
    await rm(deployRoot, { recursive: true, force: true });
  }
});

test("TC-AUTO-019 后台推进：全速模式一轮连推多步，阻塞后不重复推进", async () => {
  const created = await call("POST", "/api/v1/admin/projects", {
    name: "后台推进项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}` },
    autopilotOptions: { scaffold: false, pipeline: false, deployTest: false },
  });
  const projectId = created.json.data.id;
  const audit = new AuditService(pool, { schemaVersion: "1" });
  const autopilot = new ProjectAutopilotService(pool, audit);
  // 默认全速模式（followSchedule=false, stepsPerTick=3）：freeze → design → build（无编码 agent 阻塞）一轮完成
  const picked = await autopilot.autoAdvanceNext();
  assert.equal(picked.projectId, Number(projectId));
  assert.equal(picked.blocked, true);
  assert.equal(picked.blockTopic, "coding_agent");
  const blocked = await autopilot.autoAdvanceNext();
  assert.equal(blocked.advanced, 0);
  const decisions = await call("GET", `/api/v1/admin/projects/${projectId}/decisions?status=pending`);
  assert.equal(decisions.json.data.items.some((item: any) => item.topic === "coding_agent"), true);

  // 阻塞是「新事件」：裁决后重试再次阻塞，应新起一条 pending 裁决（不复用已裁决的同 topic）
  const first = decisions.json.data.items.find((item: any) => item.topic === "coding_agent");
  await call("POST", `/api/v1/admin/projects/${projectId}/decisions/${first.id}/decide`, { decision: "人工接手", decidedBy: "老板" });
  const retried = await autopilot.advancePlan(projectId);
  assert.equal(retried.blocked, true);
  assert.equal(retried.blockTopic, "coding_agent");
  const reopened = await call("GET", `/api/v1/admin/projects/${projectId}/decisions?status=pending`);
  assert.equal(reopened.json.data.items.some((item: any) => item.topic === "coding_agent"), true);
  const all = await pool.query("SELECT count(*)::int AS n FROM stat.project_decision WHERE project_id = $1 AND topic = 'coding_agent'", [projectId]);
  assert.equal(all.rows[0].n, 2);
});

test("TC-AUTO-023 自动驾驶初始设置：默认值、修改与校验", async () => {
  const def = await call("GET", "/api/v1/admin/autopilot/settings");
  assert.equal(def.json.code, 0);
  assert.equal(def.json.data.parallelProjects, 2);
  assert.equal(def.json.data.followSchedule, false);
  assert.equal(def.json.data.stepsPerTick, 3);
  const updated = await call("PUT", "/api/v1/admin/autopilot/settings", { parallelProjects: 4, followSchedule: true });
  assert.equal(updated.json.data.parallelProjects, 4);
  assert.equal(updated.json.data.followSchedule, true);
  assert.equal(updated.json.data.stepsPerTick, 3, "未提交的字段保持原值");
  const bad = await call("PUT", "/api/v1/admin/autopilot/settings", { parallelProjects: "abc" });
  assert.equal(bad.json.code, 400);
  assert.equal(bad.json.errorCode, "ERR-AUTO-001");
  // 越界值收敛到边界（1–8 / 1–5）
  const clamped = await call("PUT", "/api/v1/admin/autopilot/settings", { parallelProjects: 99, stepsPerTick: 0 });
  assert.equal(clamped.json.data.parallelProjects, 8);
  assert.equal(clamped.json.data.stepsPerTick, 1);
  await call("PUT", "/api/v1/admin/autopilot/settings", { parallelProjects: 2, followSchedule: false, stepsPerTick: 3 });
});

test("TC-AUTO-024 按时间表推进：未到开工日期的阶段挂起等待", async () => {
  const created = await call("POST", "/api/v1/admin/projects", {
    name: "时间表项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}` },
    autopilotOptions: { scaffold: false, pipeline: false, deployTest: false },
  });
  const projectId = created.json.data.id;
  const audit = new AuditService(pool, { schemaVersion: "1" });
  const autopilot = new ProjectAutopilotService(pool, audit);
  await autopilot.updateSettings({ followSchedule: true, parallelProjects: 1 });
  try {
    const first = await autopilot.autoAdvanceNext();
    assert.equal(first.projectId, Number(projectId));
    assert.equal(first.scheduleHold, undefined, "freeze 计划开工为今天，应放行");
    const second = await autopilot.autoAdvanceNext();
    assert.equal(second.scheduleHold, true, "design 计划开工在未来，应按时间表挂起");
    assert.match(String(second.holdReason), /按时间表推进/);
    // 切全速后同一项目立即继续（不受时间表限制）
    await autopilot.updateSettings({ followSchedule: false });
    const turbo = await autopilot.autoAdvanceNext();
    assert.equal(turbo.scheduleHold, undefined);
  } finally {
    await autopilot.updateSettings({ parallelProjects: 2, followSchedule: false, stepsPerTick: 3 });
  }
});

test("TC-AUTO-025 裁决备选方案：详情与列表接口都返回 options", async () => {
  const created = await call("POST", "/api/v1/admin/projects", {
    name: "备选方案项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}` },
    autopilotOptions: { scaffold: false, pipeline: false, deployTest: false },
  });
  const projectId = created.json.data.id;
  const audit = new AuditService(pool, { schemaVersion: "1" });
  const autopilot = new ProjectAutopilotService(pool, audit);
  for (let i = 0; i < 6; i += 1) {
    const step = await autopilot.advancePlan(projectId);
    if (step.blocked === true) break;
  }
  const list = await call("GET", `/api/v1/admin/projects/${projectId}/decisions?status=pending`);
  const items = list.json.data.items as Array<any>;
  assert.ok(items.length > 0, "应有待裁决项");
  for (const item of items) {
    assert.ok(Array.isArray(item.options) && item.options.length >= 2, `裁决 ${item.topic} 应给出至少两个备选方案`);
    assert.ok(item.options.every((o: any) => typeof o.label === "string" && o.label !== ""), "备选方案必须有 label");
  }
  const detail = await call("GET", `/api/v1/admin/projects/${projectId}/autopilot`);
  const detailPending = (detail.json.data.decisions as Array<any>).filter((d) => d.status === "pending");
  assert.ok(detailPending.length > 0);
  assert.ok(detailPending.every((d) => Array.isArray(d.options) && d.options.length >= 2), "详情接口也必须返回备选方案");
});

test("TC-AUTO-026 僵尸运行回收：崩溃残留的 running 计划不再阻塞调度", async () => {
  const created = await call("POST", "/api/v1/admin/projects", {
    name: "僵尸回收项目",
    stage: "planning",
    repository: { url: `file://${fixtureRepo}` },
    autopilotOptions: { scaffold: false, pipeline: false, deployTest: false },
  });
  const projectId = created.json.data.id;
  const audit = new AuditService(pool, { schemaVersion: "1" });
  const autopilot = new ProjectAutopilotService(pool, audit);
  // 模拟进程崩溃残留：一条已 running 七小时的计划运行（超过 6 小时续跑窗口，永远不会被续跑）
  await pool.query(
    "INSERT INTO stat.project_autopilot_run (project_id, trigger, status, stage, stage_label, steps, started_at) VALUES ($1,'plan','running','plan','按计划自动推进','[]'::jsonb, now() - interval '7 hours')",
    [projectId],
  );
  const result = await autopilot.autoAdvanceNext();
  assert.notEqual(result.reason, "no_candidate", "僵尸运行回收后项目应恢复推进");
  assert.equal(result.projectId, Number(projectId));
  // 全速模式一轮连推 freeze → design → build：无编码 agent，最终停在 build 阻塞
  assert.equal(result.blocked, true);
  assert.equal(result.blockTopic, "coding_agent");
  const stale = await pool.query(
    "SELECT status, error FROM stat.project_autopilot_run WHERE project_id = $1 AND started_at < now() - interval '6 hours'",
    [projectId],
  );
  assert.equal(stale.rows[0].status, "failed");
  assert.match(String(stale.rows[0].error), /自动回收/);
  const auditRow = await pool.query(
    "SELECT 1 FROM audit.audit_log WHERE action = 'project.autopilot.run.reaped' AND object_id = $1 LIMIT 1",
    [String(projectId)],
  );
  assert.equal(auditRow.rows.length, 1, "回收动作必须写审计");
});
