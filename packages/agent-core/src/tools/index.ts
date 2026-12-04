import { ToolRegistry } from "@sqa/tool-registry";
import type { ToolContext } from "../context";
import { browserTools } from "./browser";
import { controlTools, evidenceTools, fileTools, knowledgeTools } from "./other";
import { testingTools } from "./testing";

export { observe } from "./browser";
export { sniffMime } from "./other";
export { AssertionCheck } from "./testing";

import { apiTools } from "./api";
import { checkTools } from "./checks";
import { systemTools } from "./system";
import { webTools } from "./web";

export { insideWorkspace, runCommand } from "./system";
export { htmlToText, parseSearchResults } from "./web";

export function createDefaultRegistry() {
  return new ToolRegistry<ToolContext>().registerAll([
    ...browserTools,
    ...testingTools,
    ...evidenceTools,
    ...fileTools,
    ...controlTools,
    ...knowledgeTools,
    ...checkTools,
    ...apiTools,
    ...webTools,
    ...systemTools,
  ]);
}
