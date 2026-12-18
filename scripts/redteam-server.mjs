#!/usr/bin/env node
/**
 * Starts an ISOLATED copy of the agent for the red team, on port 3100:
 * - SLACK_DRY_RUN=1: approval cards and escalations are logged, not posted,
 *   so hundreds of attacks don't flood the real approvals channel.
 * - Its own Workflow data folder, so red-team runs don't mix with yours.
 * Your `npm run dev` on port 3000 keeps working untouched.
 *
 * Needs a production build first: `npm run build`.
 */

import { spawn } from "node:child_process";

const PORT = "3100";

const child = spawn("npx", ["next", "start", "-p", PORT], {
  stdio: "inherit",
  shell: process.platform === "win32",
  env: {
    ...process.env,
    SLACK_DRY_RUN: "1",
    WORKFLOW_LOCAL_DATA_DIR: ".workflow-data-redteam",
    WORKFLOW_LOCAL_BASE_URL: `http://localhost:${PORT}`,
    PORT,
  },
});

child.on("exit", (code) => process.exit(code ?? 0));
