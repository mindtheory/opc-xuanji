#!/usr/bin/env node
/**
 * check-conservation.mjs —— 界构（BoundaryForge）spec 侧三条守恒校验（OPC-玄机 项目版）
 *
 * 与 scripts/check-spec.mjs 互补：check-spec 管"引用完整"，本脚本管"守恒"（双向覆盖 + 不漂移）：
 *   C-41 需求守恒：用例↔接口双向（漏做=ERROR、多造=WARN）；REQ↔用例（RTM 为需求登记，用例引用须存在）
 *   C-42 契约守恒：errorCodes 声明↔使用双向（未登记即用=ERROR、登记未用=WARN）；错误码格式
 *   C-43 语义守恒：实体名→表名 snake_case（保留字重命名=WARN）；枚举状态列必须 varchar(n)
 *
 * 用法：node scripts/check-conservation.mjs [--dir spec] [--rtm docs/OPC-RTM-001-需求追踪矩阵.md] [--strict]
 * 退出码：0=无 ERROR；1=有 ERROR；2=用法/目录错误。
 * 依赖：`yaml`（package.json 已声明）。
 */
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import YAML from "yaml";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIR = path.resolve(HERE, "..", "spec");
const DEFAULT_RTM = path.resolve(HERE, "..", "docs", "OPC-RTM-001-需求追踪矩阵.md");
const REQ_RE = /^REQ-[A-Za-z0-9]+-\d{3}$/i;

function snake(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

async function loadYaml(p) {
  const t = await readFile(p, "utf8");
  return YAML.parse(t);
}

async function checkPackage(pkgDir, rtmReqs) {
  const errors = [], warns = [];
  const E = await loadYaml(path.join(pkgDir, "entities.yaml"));
  const A = await loadYaml(path.join(pkgDir, "api.yaml"));
  const U = await loadYaml(path.join(pkgDir, "usecases.yaml"));

  const ops = new Map();
  for (const [p, methods] of Object.entries(A.paths || {})) {
    for (const [verb, op] of Object.entries(methods || {})) {
      if (op && op.operationId) {
        if (ops.has(op.operationId)) errors.push(`C-42 operationId 重复：${op.operationId}`);
        ops.set(op.operationId, `${verb.toUpperCase()} ${p}`);
      }
    }
  }
  const declared = new Set(A.errorCodes || []);
  const usedCodes = new Set();
  for (const [, methods] of Object.entries(A.paths || {})) {
    for (const [, op] of Object.entries(methods || {})) {
      for (const c of (op && op["x-error-codes"]) || []) usedCodes.add(c);
    }
  }

  /* C-41 用例 ↔ 接口 */
  const ucs = U.usecases || [];
  const usedOps = new Set();
  for (const uc of ucs) {
    for (const op of uc.api || []) {
      usedOps.add(op);
      if (!ops.has(op)) errors.push(`C-41 漏做：用例 ${uc.id} 引用不存在的接口 ${op}`);
    }
  }
  for (const [op, where] of ops) if (!usedOps.has(op)) warns.push(`C-41 多造：接口 ${where} 未被任何用例引用`);

  /* C-41 用例 ↔ 需求（RTM 为登记源） */
  if (rtmReqs === null) {
    warns.push("NOT_RUN：未找到 RTM 需求追踪矩阵，REQ↔用例 检查跳过（数据不足）");
  } else {
    const usedReq = new Set();
    for (const uc of ucs) {
      const reqs = [uc.requirement, ...(Array.isArray(uc.requirements) ? uc.requirements : [])].filter(Boolean);
      for (const r of reqs) {
        usedReq.add(r);
        if (!rtmReqs.has(r)) errors.push(`C-41 多造：用例 ${uc.id} 引用 RTM 中不存在的需求 ${r}`);
      }
    }
    let nfr = 0;
    for (const r of rtmReqs) {
      if (/-NFR-/i.test(r)) { nfr++; continue; }   // 非功能需求不要求用例（豁免）
      if (!usedReq.has(r)) warns.push(`C-41 漏做：需求 ${r} 未被任何用例覆盖（可能未开工）`);
    }
    if (nfr) warns.push(`C-41 豁免：${nfr} 条 NFR 非功能需求不要求用例（已按规则跳过）`);
  }

  /* C-42 错误码双向 */
  for (const c of usedCodes) if (!declared.has(c)) errors.push(`C-42 未登记即用：错误码 ${c} 被接口使用但未在根 errorCodes 声明`);
  for (const c of declared) {
    if (!usedCodes.has(c)) warns.push(`C-42 登记未用：错误码 ${c} 已声明但未被任何接口使用（多造）`);
    if (!/^ERR-[A-Z]+-\d{3}$/.test(c)) errors.push(`C-43 错误码格式：${c} 应为 ERR-<域大写>-<3位>`);
  }

  /* C-43 语义守恒 */
  const ents = E.entities || [];
  const seenName = new Set(), seenTable = new Set();
  for (const e of ents) {
    if (seenName.has(e.name)) errors.push(`C-43 实体重名：${e.name}`);
    seenName.add(e.name);
    const t = (e.table || "").split(".").pop();
    if (seenTable.has(e.table)) errors.push(`C-43 表重名：${e.table}`);
    seenTable.add(e.table);
    if (t !== snake(e.name)) warns.push(`C-43 命名漂移（待人工确认）：${e.name} 的 table 应为「${snake(e.name)}」，实际「${e.table}」——保留字重命名须登记`);
    for (const a of e.attributes || []) {
      if (["status", "state"].includes(a.name) && !/^varchar\(/.test(a.type || "")) {
        errors.push(`C-43 枚举列类型漂移：${e.name}.${a.name} 应为 varchar(n)，实际 ${a.type}`);
      }
    }
  }

  return { errors, warns, stats: { entities: ents.length, usecases: ucs.length, ops: ops.size } };
}

async function main() {
  const argv = process.argv.slice(2);
  let dir = DEFAULT_DIR, rtmPath = DEFAULT_RTM, strict = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dir") dir = path.resolve(argv[++i]);
    else if (argv[i] === "--rtm") rtmPath = path.resolve(argv[++i]);
    else if (argv[i] === "--strict") strict = true;
    else if (argv[i] === "--help") { console.log("用法：node scripts/check-conservation.mjs [--dir spec] [--rtm <RTM.md>] [--strict]"); return 0; }
    else { console.error(`未知参数：${argv[i]}`); return 2; }
  }
  let pkgs;
  try {
    pkgs = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name);
  } catch (e) { console.error(`目录错误：${e.message}`); return 2; }

  let rtmReqs = null;
  try {
    const txt = await readFile(rtmPath, "utf8");
    const s = new Set(txt.match(/REQ-[A-Za-z0-9]+-\d{3}/gi) || []);
    rtmReqs = s.size ? s : null;
  } catch { rtmReqs = null; }

  let allErr = 0, allWarn = 0;
  for (const p of pkgs) {
    const { errors, warns, stats } = await checkPackage(path.join(dir, p), rtmReqs);
    allErr += errors.length; allWarn += warns.length;
    const tag = errors.length ? "FAIL" : warns.length ? "WARN" : "PASS";
    console.log(`[${tag}] ${p}（${stats.entities} 实体 / ${stats.usecases} 用例 / ${stats.ops} 接口）`);
    errors.forEach((x) => console.log(`  ERROR ${x}`));
    warns.slice(0, 30).forEach((x) => console.log(`  WARN  ${x}`));
    if (warns.length > 30) console.log(`  ... 另有 ${warns.length - 30} 条 WARN`);
  }
  const ok = allErr === 0 && (!strict || allWarn === 0);
  console.log(`\n守恒检查：${pkgs.length} 个规格包，ERROR ${allErr}，WARN ${allWarn} → ${ok ? "PASS" : "FAIL"}`);
  return ok ? 0 : 1;
}
main().then((c) => process.exit(c)).catch((e) => { console.error(e); process.exit(2); });
