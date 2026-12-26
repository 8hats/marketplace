// Paseo evaluates this file as one string, without a path to the plugin folder. The connector, the
// shim and the `rooms` command are therefore carried as text and written to the plugin's private
// storage before they run.
import connectorSource from "./server/connector/cowork-mcp.txt";
import commandSource from "./server/rooms-command.mjs.txt";
import shimSource from "./server/shim.mjs.txt";
import { createPlugin } from "./server/plugin.mjs";
import * as pageCalls from "./shared/page";

export default createPlugin({ connectorSource, shimSource, commandSource, pageCalls });
