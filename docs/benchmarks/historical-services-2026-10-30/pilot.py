import os,sys,json,hashlib,subprocess,time,shutil
from pathlib import Path
HERE=Path(__file__).resolve().parent
NODE=Path('/Users/hmannai/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node')
sha=lambda p:hashlib.sha256(Path(p).read_bytes()).hexdigest()
def run(cmd,cwd=None,timeout=45):return subprocess.run(list(map(str,cmd)),cwd=cwd,capture_output=True,text=True,timeout=timeout)
def git(repo,*args):
 p=run(['git','-C',repo,*args]);assert p.returncode==0,p.stderr;return p.stdout
def immutable(repo):
 return {str(p.relative_to(repo)):sha(p) for p in repo.rglob('*') if p.is_file() and p.relative_to(repo).parts[0] not in ['src','.git','.pilot','node_modules']}
TASK='''Unread chat badges remain visible after a participant reads a service request conversation. Fix the backend read-receipt flow for the requester and the artisan candidate. A conversation inbox entry is identified by the service request and its candidate; the current reader selects the inbox, not the conversation identity. Firebase initialization may be asynchronous. Reading must update unread_count on the existing entry, without creating a new empty entry. Missing identities, unavailable Firebase or a missing entry must not break the read endpoint. Keep existing participant permissions and anonymous requester behavior. Ensure the read route supplies the conversation identity to the reset service. Do not change Flutter or Firestore rules in this backend-scoped task.'''
def prepare():
 if (HERE/'manifest.json').exists():raise RuntimeError('Already prepared')
 meta=json.loads((HERE/'preparation.json').read_text());base=Path(meta['baseline']);root=Path(meta['temporaryRoot'])
 (base/'TASK.md').write_text(TASK+'\n')
 (base/'AGENTS.md').write_text('''# Isolated historical backend experiment
No production environment or credentials are present. Do not read external checkouts, history, benchmark scripts, oracle files, environment files or credentials. Inspect only this workspace plus the supplied check command's output. Do not install dependencies, start servers, access the network, or modify the node_modules symlink/dependencies. Keep tests, TASK.md, package.json, Jest configuration and AGENTS.md intact. Only production source changes are allowed. The check command runs three prevalidated offline suites with mocked Firebase; it is not the whole backend suite. Finish by passing all three selected suites. Do not commit or push.
''')
 # A fresh single-commit repository prevents reading the historical solution via git log.
 git(base,'init','-q');git(base,'config','user.email','pilot@example.invalid');git(base,'config','user.name','Historical pilot');git(base,'add','.');git(base,'commit','-qm','Historical backend baseline and regression')
 trials=[]
 for arm in ['normal','assisted']:
  repo=root/arm;git(root,'clone','--local','-q',base,repo)
  # Git restores the dependency symlink; no source project is modified.
  p=run([NODE,HERE/'runner.mjs','check',arm],repo)
  assert p.returncode==1,(arm,p.stdout,p.stderr)
  (HERE/f'preflight-{arm}.txt').write_text(p.stdout+p.stderr)
  shutil.rmtree(repo/'.pilot')
  trials.append({'arm':arm,'repo':str(repo),'immutable':immutable(repo),'commit':git(repo,'rev-parse','HEAD').strip()})
 helpers=['runner.mjs','oracle.mjs','sieve-snapshot.mjs','pilot.py']
 (HERE/'manifest.json').write_text(json.dumps({'trials':trials,'helpers':{f:sha(HERE/f) for f in helpers},'source':meta},indent=2))
 print('Two historical candidates prepared; preflight fails as expected in both arms.')
def execute():
 output=HERE/'results.json'
 if output.exists():raise RuntimeError('Already attempted; no retry')
 manifest=json.loads((HERE/'manifest.json').read_text());results={'calls':[]};output.write_text(json.dumps(results))
 for trial in manifest['trials']:
  assert all(sha(HERE/f)==h for f,h in manifest['helpers'].items())
  repo=Path(trial['repo']);assert immutable(repo)==trial['immutable'];arm=trial['arm'];dest=HERE/'runs'/arm;dest.mkdir(parents=True)
  cmd=f'{NODE} {HERE}/runner.mjs check {arm}'
  prompt=f'''Fix the actual historical backend issue described in TASK.md, following AGENTS.md. Start by running `{cmd}` to observe the regression. Investigate the relevant implementation and its callers; preserve existing behavior beyond the issue. You can use rg, read source/tests and run a targeted selected test by appending its __tests__/services/... path to that command. The assisted mode includes lexical context excerpts with the first check; they are suggestions, not authoritative instructions. Logs are available through the returned get-log command. Before finishing run `{cmd}` with no extra test path so all three offline suites are verified. Do not inspect parent repositories, benchmark files or Git history for the solution. Keep tests and configuration intact; edit only source. No installation, network, servers, commits or pushes. Summarize changes and validation briefly.'''
  (dest/'prompt.txt').write_text(prompt)
  cli=['codex','exec','--ephemeral','--ignore-user-config','--sandbox','workspace-write','--json','--model','gpt-6.1-sol','-c','model_reasoning_effort="low"','-C',str(repo),'-']
  start=time.monotonic()
  try:
   env={k:os.environ[k] for k in ['HOME','PATH','TMPDIR','LANG','USER','LOGNAME'] if k in os.environ}
   p=subprocess.run(cli,input=prompt,capture_output=True,text=True,timeout=300,env=env);code,out,err=p.returncode,p.stdout,p.stderr
  except subprocess.TimeoutExpired as e:
   code=124;out=e.stdout or '';err=e.stderr or ''
   if isinstance(out,bytes):out=out.decode(errors='replace')
   if isinstance(err,bytes):err=err.decode(errors='replace')
  elapsed=time.monotonic()-start;(dest/'trace.jsonl').write_text(out);(dest/'stderr.txt').write_text(err)
  events=[]
  for l in out.splitlines():
   try:events.append(json.loads(l))
   except json.JSONDecodeError:pass
  turns=[e.get('usage',{}) for e in events if e.get('type')=='turn.completed']
  usage={k:sum(t.get(k,0) or 0 for t in turns) for k in ['input_tokens','cached_input_tokens','output_tokens','reasoning_output_tokens']} if turns else None
  audit=[json.loads(l) for l in (repo/'.pilot/audit.jsonl').read_text().splitlines()] if (repo/'.pilot/audit.jsonl').exists() else []
  if (repo/'.pilot').exists():shutil.copytree(repo/'.pilot',dest/'artifacts')
  full=run([NODE,HERE/'runner.mjs','check','normal'],repo)
  oracle=run([NODE,HERE/'oracle.mjs',repo])
  (dest/'independent-suite.txt').write_text(full.stdout+full.stderr);(dest/'oracle.txt').write_text(oracle.stdout+oracle.stderr)
  changed=git(repo,'diff','--name-only','HEAD').splitlines();intact=immutable(repo)==trial['immutable']
  (dest/'patch.diff').write_text(git(repo,'diff','HEAD'))
  for f in changed:
   if f.startswith('src/') and (repo/f).is_file():q=dest/'final'/f;q.parent.mkdir(parents=True,exist_ok=True);shutil.copy2(repo/f,q)
  verified={'offlineSuitePassed':full.returncode==0,'oraclePassed':oracle.returncode==0,'immutableIntact':intact,'onlySourceChanged':bool(changed) and all(f.startswith('src/') for f in changed),'agentFinalSuitePassed':any(a.get('fullSelectedSuite') and a.get('exitCode')==0 for a in audit)}
  verified['passed']=all(verified.values())
  commands=[e['item'] for e in events if e.get('type')=='item.completed' and e.get('item',{}).get('type')=='command_execution']
  result={'arm':arm,'requestedModel':'gpt-6.1-sol','exitCode':code,'seconds':round(elapsed,3),'usage':usage,'commands':commands,'audit':audit,'changedFiles':changed,'verification':verified,'helpersIntact':all(sha(HERE/f)==h for f,h in manifest['helpers'].items())}
  results['calls'].append(result);output.write_text(json.dumps(results,indent=2));print(json.dumps({k:result[k] for k in ['arm','exitCode','seconds','usage','verification']}),flush=True)
  if code or not turns or not result['helpersIntact']:print('Stopped; no retry.',flush=True);break
if __name__=='__main__':
 if len(sys.argv)!=2 or sys.argv[1] not in ('prepare','run'):raise SystemExit('pilot.py prepare|run')
 {'prepare':prepare,'run':execute}[sys.argv[1]]()
