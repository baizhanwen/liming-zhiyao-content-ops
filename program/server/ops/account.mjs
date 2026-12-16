import { existsSync, lstatSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { openAccounts, operationsHome } from "./auth.mjs";

process.umask(0o077);
let accounts;
try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    local: { type: "boolean" }, file: { type: "boolean" },
  } });
  const [action, name] = positionals;
  if (!action || positionals.length > 2) throw new Error("用法：invite|reset|disable|grant|revoke <账号> 或 list");
  const home = operationsHome(values.local);
  accounts = openAccounts(home);
  const file = name && /^[a-z][a-z0-9_.-]{2,31}$/.test(name) ? path.join(home, "activate-" + name + ".txt") : null;
  if (file && existsSync(file) && !lstatSync(file).isFile()) throw new Error("无效的激活码文件。");
  const result = accounts.manage(action, name);
  if (file && (result || action === "disable") && existsSync(file)) unlinkSync(file);
  if (action === "list") console.table(result);
  else if (result) {
    if (values.file) {
      writeFileSync(file, result + "\n", { mode: 0o600, flag: "wx" });
      console.log("一次性激活码，30 分钟有效，请在本机私下查看", file);
    } else console.log("一次性激活码，30 分钟有效，请勿转发或记录到日志\n" + result);
  } else console.log("已更新运维权限，旧会话已失效。");
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { accounts?.close(); }
