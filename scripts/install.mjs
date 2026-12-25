#!/usr/bin/env node
import { runDeployment } from "./deployment.mjs";

process.exitCode = runDeployment(process.argv.slice(2));
