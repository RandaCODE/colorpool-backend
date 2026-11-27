/**
 * COLORPOOL STAGE 2C-5M-13: STDOUT BUFFER BLOCKING DIAGNOSTIC TEST SCRIPT
 */

const assert = require('assert');
const { spawn } = require('child_process');
const http = require('http');
const axios = require('axios');
const path = require('path');

async function runDiagnostic() {
    console.log("Starting Child Process Stdout Buffer Diagnostic...");

    const scriptBlocked = `
        const http = require('http');
        const server = http.createServer((req, res) => res.end('OK'));
        server.listen(3099, '127.0.0.1', () => {
            // Fill pipe buffer over 64KB without draining
            for (let i = 0; i < 5000; i++) {
                process.stdout.write('UNREAD LOG LINE MULTIPLE CHARACTERS FILLING PIPE BUFFER ' + i + '\\n');
            }
        });
    `;

    const scriptDrained = `
        const http = require('http');
        const server = http.createServer((req, res) => res.end('OK'));
        server.listen(3098, '127.0.0.1');
    `;

    // Test A: Undrained stdout stream (pipe) filling up
    const procA = spawn(process.execPath, ['-e', scriptBlocked], { stdio: ['ignore', 'pipe', 'pipe'] });
    // Intentionally NOT reading procA.stdout

    await new Promise(r => setTimeout(r, 2500));

    let blockedA = false;
    try {
        await axios.get('http://127.0.0.1:3099', { timeout: 1000 });
    } catch (e) {
        blockedA = true;
    }
    procA.kill('SIGKILL');
    console.log(`Diagnostic Result - Undrained Stdout Process Blocked: ${blockedA}`);

    // Test B: Drained stdout stream process
    const procB = spawn(process.execPath, ['-e', scriptDrained], { stdio: ['ignore', 'pipe', 'pipe'] });
    procB.stdout.resume();
    procB.stderr.resume();

    let responsiveB = false;
    for (let i = 0; i < 20; i++) {
        try {
            const resB = await axios.get('http://127.0.0.1:3098', { timeout: 1000 });
            if (resB.status === 200) {
                responsiveB = true;
                break;
            }
        } catch (e) {}
        await new Promise(r => setTimeout(r, 300));
    }
    procB.kill('SIGKILL');
    console.log(`Diagnostic Result - Drained Stdout Process Responsive: ${responsiveB}`);

    assert.strictEqual(blockedA, true, "Undrained stdout pipe buffer filling up must block process execution");
    assert.strictEqual(responsiveB, true, "Drained stdout process must remain fully responsive");

    console.log("🎉 STDOUT BUFFER BLOCKING ROOT CAUSE PROVED SUCCESSFULLY!");
}

runDiagnostic().catch(err => {
    console.error("❌ Diagnostic Failed:", err);
    process.exit(1);
});
