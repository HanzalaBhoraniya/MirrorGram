import { spawn } from 'child_process';

const child = spawn(process.execPath, ['--experimental-strip-types', 'server.ts'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    NODE_ENV: process.env.NODE_ENV || 'production',
  },
});

child.on('exit', (code) => {
  process.exit(code ?? 0);
});
