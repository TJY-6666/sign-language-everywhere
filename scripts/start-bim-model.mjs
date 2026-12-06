import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const executable = process.env.BIM_LLAMA_SERVER || fileURLToPath(new URL('../output/bim-local-ai/llama-b13019/llama-server.exe', import.meta.url));
const model = process.env.BIM_MODEL_FILE || fileURLToPath(new URL('../output/bim-local-ai/qwen2.5-1.5b-instruct-q4_k_m.gguf', import.meta.url));
const child = spawn(executable, ['--model', model, '--host', '127.0.0.1', '--port', '4332', '--ctx-size', '2048',
  '--parallel', '1', '--threads', '6', '--n-gpu-layers', '0', '--log-disable'], { stdio: 'inherit', windowsHide: true });
child.on('error', error => { console.error(`Couldn’t start the local BIM sentence model. ${error.code ?? ''}`); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
