import { execFile } from "node:child_process";
const script = "C:/Users/connessn/.pi/agent/extensions/convert-pdf/pdf2text.py";
const root = "C:/Users/connessn/Datas/02_RECHERCHE/00_Biblio/Doc_tech_fedoo";
execFile("python", [script, root], { encoding: "utf-8", timeout: 600000, windowsHide: true, maxBuffer: 10485760 }, (err, stdout, stderr) => {
  const e = err;
  console.log("ERR?:", e ? { code: e.code, codeType: typeof e.code, killed: e.killed, signal: e.signal, errno: e.errno, msg: (e.message||"").slice(0,160) } : null);
  console.log("stdout tail:", JSON.stringify(String(stdout).split("\n").slice(-3)));
});
