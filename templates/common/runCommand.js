import { spawn } from 'cross-spawn';

// --- HELPER: Run a command and wait for it to finish ---
export default async function runCommand(command, args, options = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            stdio: options.silent ? 'ignore' : 'inherit', // Hide output if silent is requested
            shell: true,
            ...options
        });
        // Also reject on spawn errors — cross-spawn rewrites a Windows exit code
        // of 1 (with shell: true) into a fake ENOENT 'error' event, which would
        // otherwise crash the CLI instead of reaching the caller's try/catch.
        child.on('error', (err) => reject(err));
        child.on('close', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`Command failed: ${command} ${args.join(' ')}`));
        });
    });
}
