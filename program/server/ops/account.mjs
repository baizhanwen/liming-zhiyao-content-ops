import { existsSync, lstatSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { browserOrigin, openAccounts, operationsHome } from "./auth.mjs";

process.umask(0o077);
let accounts;
try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    local: { type: "boolean" }, file: { type: "boolean" }, link: { type: "boolean" },
  } });
  const [action, target] = positionals;
  const first = action === "open";
  if (!action || positionals.length !== (first || action === "list" ? 1 : 2)) {
    throw new Error("用法：open、list 或 invite|reset|disable|grant|revoke <账号>");
  }
  const name = first ? "liming.ops" : target;
  const link = first || values.link;
  if ((link && (values.file || !process.stdout.isTTY)) ||
      (process.env.GITHUB_ACTIONS && ["open", "invite", "reset"].includes(action))) {
    throw new Error("请在私有交互终端中开通账号，链接不能写入文件或构建日志。");
  }
  const origin = link ? browserOrigin(Number((!values.local && process.env.LIMING_OPS_TUNNEL_PORT) || process.env.LIMING_OPS_PORT || 3100)) : "";
  const home = operationsHome(values.local);
  accounts = openAccounts(home);
  const file = name && /^[a-z][a-z0-9_.-]{2,31}$/.test(name) ? path.join(home, "activate-" + name + ".txt") : null;
  if (file && existsSync(file) && !lstatSync(file).isFile()) throw new Error("无效的激活码文件。");
  const result = accounts.manage(action, name);
  if (file && (result || action === "disable") && existsSync(file)) unlinkSync(file);
  if (action === "list") console.table(result);
  else if (first && !result) console.log("服务器已有账号或其他待开通邀请，请使用原账号登录。\n" + origin + "/");
  else if (result) {
    if (link) {
      console.log(name + " · 请在 30 分钟内打开一次性链接。请勿分享或刷新开通页。\n" + origin + "/#activate=" + result);
    } else if (values.file) {
      writeFileSync(file, result + "\n", { mode: 0o600, flag: "wx" });
      console.log("一次性激活码，30 分钟有效，请在本机私下查看", file);
    } else console.log("一次性激活码，30 分钟有效，请勿转发或记录到日志\n" + result);
  } else console.log("已更新运维权限，旧会话已失效。");
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { accounts?.close(); }
