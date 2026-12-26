// Before the build: the sandbox is the desk's own interface (../ui/src), and its files find their packages (the chart library, the types of React)
// in ../ui/node_modules. A host that installs this folder's packages alone, as Cloudflare Pages does with the root directory `website`, has none
// there: they are installed here, from ui/package-lock.json. Nothing is done when they are there.
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const ui = path.join(import.meta.dirname, "../../ui");
if (!["lightweight-charts", "@types/react-dom"].every((name) => existsSync(path.join(ui, "node_modules", name)))) {
  console.log("installing the packages of ../ui");
  execSync("npm ci --no-audit --no-fund", { cwd: ui, stdio: "inherit" });
}
