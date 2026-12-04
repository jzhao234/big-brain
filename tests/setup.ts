import os from "node:os";

// Tests run git. Keep the machine's own git config out of them, so a global
// core.hooksPath (which turns off the hooks tests put in .git/hooks), a commit
// template or signing behaves the same as on a fresh CI runner.
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = "1";
