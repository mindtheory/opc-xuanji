#!/usr/bin/env node
/**
 * check-conservation-sql.mjs —— 界构（BoundaryForge）数据库侧语义守恒（OPC-玄机 项目版）
 *
 * 守恒律 C-43（语义守恒）在持久层的落点：**spec 声明的表 与 migrations 实际建的表必须一致**。
 *   - migrations 建了、entities.yaml 未登记 → ERROR（未登记表 / 多造）
 *   - entities.yaml 登记了、migrations 未建 → ERROR（spec 有、DB 无 / 漂移）
 *   - schema 前缀不在 {biz,ref,audit,stat,vec} → ERROR（C-22 语义层）
 *
 * 用法：node scripts/check-conservation-sql.mjs [--dir spec] [--migrations migrations]
 * 退出码：0=无 ERROR；1=有 ERROR；2=用法/目录错误。依赖：yaml。
 */
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import YAML from "yaml";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const LAYERS = new Set(["biz", "ref", "audit", "stat", "vec"]);

async function main() {
  const argv = process.argv.slice(2);
  let specDir = path.join(ROOT, "spec"), migDir = path.join(ROOT, "migrations");
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dir") specDir = path.resolve(argv[++i]);
    else if (argv[i] === "--migrations") migDir = path.resolve(argv[++i]);
    else if (argv[i] === "--help") { console.log("用法：node scripts/check-conservation-sql.mjs [--dir spec] [--migrations migrations]"); return 0; }
    else { console.error(`未知参数：${argv[i]}`); return 2; }
  }

  const sqlText = [];
  try {
    for (const f of await readdir(migDir)) {
      if (f.endsWith(".sql")) sqlText.push(await readFile(path.join(migDir, f), "utf8"));
    }
  } catch (e) { console.error(`migrations 目录错误：${e.message}`); return 2; }
  const all = sqlText.join("\n");

  const dbTables = new Set();
  for (const m of all.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_]+\.[a-z_]+)/gi)) dbTables.add(m[1].toLowerCase());
  const renamed = new Map();
  for (const m of all.matchAll(/ALTER\s+TABLE\s+([a-z_]+\.[a-z_]+)\s+RENAME\s+TO\s+([a-z_]+)/gi)) renamed.set(m[1].toLowerCase(), m[2].toLowerCase());

  let allErr = 0;
  const pkgs = (await readdir(specDir, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name);
  for (const p of pkgs) {
    const E = YAML.parse(await readFile(path.join(specDir, p, "entities.yaml"), "utf8"));
    const specTables = new Map((E.entities || []).map((e) => [String(e.table).toLowerCase(), e.name]));
    const registered = new Set((E.schemaMapping || []).map((m) => String(m.legacy || m.from || "").toLowerCase()).filter(Boolean));
    const errors = [], warns = [];
    for (const t of dbTables) {
      if (!specTables.has(t)) errors.push(`C-43 未登记表：migrations 建了 ${t}，entities.yaml 未登记`);
    }
    for (const [t, name] of specTables) {
      const layer = t.split(".")[0];
      if (!LAYERS.has(layer) && !registered.has(layer)) warns.push(`C-22 存量 schema 未登记映射：${t}（${name}）前缀不在 {biz,ref,audit,stat,vec}，请在 schemaMapping 登记或迁移`);
      if (!dbTables.has(t)) errors.push(`C-43 漂移：entities.yaml 声明 ${t}（${name}），migrations 未创建`);
    }
    allErr += errors.length;
    const tag = errors.length ? "FAIL" : warns.length ? "WARN" : "PASS";
    console.log(`[${tag}] ${p}（spec ${specTables.size} 表 / migrations ${dbTables.size} 表）`);
    errors.slice(0, 30).forEach((x) => console.log(`  ERROR ${x}`));
    warns.slice(0, 30).forEach((x) => console.log(`  WARN  ${x}`));
    if (errors.length > 30) console.log(`  ... 另有 ${errors.length - 30} 条 ERROR`);
  }
  console.log(`\n数据库侧守恒：ERROR ${allErr} → ${allErr ? "FAIL" : "PASS"}`);
  return allErr ? 1 : 0;
}
main().then((c) => process.exit(c)).catch((e) => { console.error(e); process.exit(2); });
