import { spawn } from 'node:child_process';
import readline from 'node:readline';
import fs from 'node:fs';

export class RpcClient {
  constructor(command, cwd, stderrFile) {
    this.nextId = 1; this.pending = new Map(); this.failure = null;
    this.stderr = fs.createWriteStream(stderrFile);
    this.child = spawn(command[0], command.slice(1), { cwd, windowsHide: true, stdio: ['pipe','pipe','pipe'] });
    this.child.stderr.pipe(this.stderr);
    this.lines = readline.createInterface({input:this.child.stdout});
    this.lines.on('line', line => {
      try {
        const response = JSON.parse(line), pending = this.pending.get(response.id);
        if (!pending) throw Error('Unexpected RPC response id');
        this.pending.delete(response.id); clearTimeout(pending.timer);
        if (response.error) pending.reject(Error(response.error));
        else pending.resolve({response,wallMs:performance.now()-pending.started});
      } catch (e) { this.fail(e); }
    });
    this.child.on('error',e=>this.fail(e));
    this.child.stdin.on('error',e=>this.fail(e));
    this.child.on('exit',(code,signal)=>this.fail(Error(`Adapter exited: ${code ?? signal}`)));
  }
  fail(error) {
    this.failure ??= error;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); }
    this.pending.clear();
  }
  request(payload, watchdogMs=10000) {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve,reject)=>{
      const id=this.nextId++, started=performance.now();
      const timer=setTimeout(()=>{
        this.fail(Error(`Hard watchdog on ${payload.kind}: ${watchdogMs}ms`)); this.child.kill();
      },watchdogMs);
      this.pending.set(id,{resolve,reject,timer,started});
      this.child.stdin.write(JSON.stringify({id,...payload})+'\n');
    });
  }
  async close() {
    if (!this.failure) try { await this.request({kind:'close'},3000); } catch {}
    this.child.stdin.end(); this.child.kill(); this.lines.close();
    this.fail(Error('Adapter closed')); this.stderr.end();
  }
}
