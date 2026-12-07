#!/usr/bin/env node
import { runPiOAuthLoginEntry } from "./providers/pi-oauth-login.js";

void runPiOAuthLoginEntry(process.argv.slice(2));
