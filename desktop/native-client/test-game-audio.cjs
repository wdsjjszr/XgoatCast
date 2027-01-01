// Real process loopback, restricted to the fixture PIDs. No desktop, mic or RTC.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawn, execFileSync} = require('node:child_process');
const {once} = require('node:events');
assert.equal(process.platform, 'win32');
const exe = path.resolve(process.argv[2]), dir = path.resolve(process.argv[3]);
const baseline = process.argv.includes('--baseline');
const generic = process.argv.includes('--generic');
const root = path.join(dir, 'fixtures/steamapps/common', generic ? 'Sample Title' : 'PBZ');
const game = path.join(root, generic ? 'bin/x64/OrbitMock.exe' : 'platform/steam/PBZ.exe');
const helper = path.join(root, generic ? 'services/OrbitAgent.exe' : 'ProjectPBZ/Binaries/Win64/crashpad_handler.exe');
const other = path.join(dir, 'fixtures/Other', path.basename(helper));
const voice = path.join(dir, 'fixtures/HeyBoxChat.exe');
// Keep the isolation probe off harmonics of both the 440 and 880 Hz fixtures.
const voiceHz = 3710;
for (const file of [game, helper, other]) fs.mkdirSync(path.dirname(file), {recursive:true});
const compiler = path.join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
execFileSync(compiler, ['/nologo','/target:exe','/out:'+game,path.join(__dirname,'ToneDynamic.cs')]);
for (const file of [helper, other, voice]) fs.copyFileSync(game, file);

function amplitude(data, hz, from=1, until=Infinity) {
  let total = 0, count = 0;
  for (let start = Math.round(48000*from); start + 4800 <= Math.min(data.length/4,48000*until); start += 4800) {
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

async function measure(name, child, testTreeConsent=false, includeVoice=false) {
  const processes = [];
  try {
    for (const [file,args] of [[game,child ? ['440',child,testTreeConsent?'tone':'silent'] : ['440']], [voice,[String(voiceHz)]]]) {
      const tone = spawn(file,args,{windowsHide:true});
      processes.push(tone);
      const [ready] = await once(tone.stdout,'data', {signal:AbortSignal.timeout(5000)});
      assert.equal(ready.toString().trim(),'ready');
    }
    const config = path.join(dir,name+'.json'), output = path.join(dir,name+'.pcm');
    const included=[path.parse(game).name];
    if(includeVoice) included.push(path.parse(voice).name);
    fs.writeFileSync(config,JSON.stringify({pids:processes.map(p=>p.pid),excluded:[],included,captureMs:2200,testTreeConsent}));
    execFileSync(exe,['--audio-test',config,output],{windowsHide:true,timeout:20000});
    const data = fs.readFileSync(output);
    if (testTreeConsent) {
      const sample=(from,until)=>[440,880,voiceHz].map(hz=>amplitude(data,hz,from,until));
      const before=sample(.2,.8), during=sample(1.6,2.6), after=sample(3.4,4);
      console.log({before,during,after});
      assert([...before,...after].every(value=>value<.0001),'Tree leaked outside consent window');
      assert(during[0]>.002 && during[1]>.002,'Explicit tree authorization did not share parent and child');
      assert(during[2]<Math.min(during[0],during[1])*.05,'Separate voice process leaked under consent');
      return;
    }
    return {game:amplitude(data,440), voice:amplitude(data,voiceHz)};
  } finally {
    for (const tone of processes) {
      if (tone.exitCode !== null || !tone.pid) continue;
      tone.stdin.end('\n');
      await once(tone,'exit');
    }
  }
}

(async()=>{
  const control = await measure('voice-on',null,false,true);
  assert(control.voice > .002 && control.game > .002,'Both selected test tones must be audible');
  const alone = await measure('alone');
  const bundled = await measure('bundled',helper);
  const unrelated = await measure('unrelated',other);
  console.log(JSON.stringify({baseline,voiceHz,control,alone,bundled,unrelated},null,2));
  assert(alone.game > .002, 'No game tone in control');
  for (const sample of [alone,bundled,unrelated]) assert(sample.voice < .0001, 'Unselected voice leaked');
  assert(unrelated.game < .0001, 'Untrusted child must block the broad capture');
  if (baseline) assert(bundled.game < .0001, 'Old mute did not reproduce');
  else assert(bundled.game > alone.game*.5, 'Bundled silent helper muted the selected game');
  if (generic && !baseline) await measure('consent',other,true);
})().catch(error=>{console.error(error);process.exitCode=1;});
