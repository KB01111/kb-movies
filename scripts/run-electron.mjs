import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import electron from 'electron';

if (existsSync('.env')) process.loadEnvFile('.env');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, ['.', ...process.argv.slice(2)], { env, stdio: 'inherit' });
child.on('exit', code => { process.exitCode = code ?? 1; });
