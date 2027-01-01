// Real process loopback, restricted to the fixture PIDs. No desktop, mic or RTC.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawn, execFileSync} = require('node:child_process');
const {once} = require('node:events');
assert.equal(process.platform, 'win32');
const exe = path.resolve(process.argv[2]), dir = path.resolve(process.argv[3]);
const baseline = process.argv[4] === '--baseline';
const root = path.join(dir, 'fixtures', 'PBZ');
const game = path.join(root, 'platform/steam/PBZ.exe');
const helper = path.join(root, 'ProjectPBZ/Binaries/Win64/crashpad_handler.exe');
const other = path.join(dir, 'fixtures/Other/crashpad_handler.exe');
const voice = path.join(dir, 'fixtures/HeyBoxChat.exe');
for (const file of [game, helper, other]) fs.mkdirSync(path.dirname(file), {recursive:true});
const compiler = path.join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
execFileSync(compiler, ['/nologo','/target:exe','/out:'+game,path.join(__dirname,'ToneDynamic.cs')]);
for (const file of [helper, other, voice]) fs.copyFileSync(game, file);

function amplitude(data, hz) {
  let total = 0, count = 0;
  for (let start = 48000; start + 4800 <= data.length/4; start += 4800) {
    let re = 0, im = 0;
    for (let i = 0; i < 4800; i++) {
      const value = data.readInt16LE((start+i)*4)/32768, phase = 2*Math.PI*hz*i/48000;
      re += value*Math.cos(phase); im += value*Math.sin(phase);
    }
    total += Math.hypot(re, im)/4800; count++;
  }
  assert(count >= 5, 'Missing PCM packets');
  return total/count;
}

async function measure(name, child) {
  const processes = [];
  try {
    for (const [file,args] of [[game,child ? ['440',child,'silent'] : ['440']], [voice,['1320']]]) {
      const tone = spawn(file,args,{windowsHide:true});
      processes.push(tone);
      const [ready] = await once(tone.stdout,'data', {signal:AbortSignal.timeout(5000)});
      assert.equal(ready.toString().trim(),'ready');
    }
    const config = path.join(dir,name+'.json'), output = path.join(dir,name+'.pcm');
    fs.writeFileSync(config,JSON.stringify({pids:processes.map(p=>p.pid),excluded:[],included:['pbz'],captureMs:2200}));
    execFileSync(exe,['--audio-test',config,output],{windowsHide:true,timeout:20000});
    const data = fs.readFileSync(output);
    return {game:amplitude(data,440), voice:amplitude(data,1320)};
  } finally {
    for (const tone of processes) {
      if (tone.exitCode !== null || !tone.pid) continue;
      tone.stdin.end('\n');
      await once(tone,'exit');
    }
  }
}

(async()=>{
  const alone = await measure('alone');
  const bundled = await measure('bundled',helper);
  const unrelated = await measure('unrelated',other);
  console.log(JSON.stringify({baseline,alone,bundled,unrelated},null,2));
  assert(alone.game > .002, 'No game tone in control');
  for (const sample of [alone,bundled,unrelated]) assert(sample.voice < .0001, 'Unselected voice leaked');
  assert(unrelated.game < .0001, 'Untrusted child must block the broad capture');
  if (baseline) assert(bundled.game < .0001, 'Old mute did not reproduce');
  else assert(bundled.game > alone.game*.5, 'Bundled silent helper muted the selected game');
})().catch(error=>{console.error(error);process.exitCode=1;});
