import subprocess,sys,os
from pathlib import Path
repo=Path(sys.argv[1]);here=Path(__file__).resolve().parent
node=Path('/Users/hmannai/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node')
target=repo/'__tests__/services/historicalOracle.private.test.js'
if target.exists():raise RuntimeError('Refusing to overwrite existing test')
try:
 target.write_bytes((here/'oracle.test.fixture').read_bytes())
 p=subprocess.run([str(node),'--experimental-vm-modules','node_modules/jest/bin/jest.js','--runInBand','--no-cache','--runTestsByPath',str(target.relative_to(repo))],cwd=repo,env={'PATH':str(node.parent)+':/usr/bin:/bin','HOME':str(repo),'NODE_ENV':'test'},capture_output=True,text=True,timeout=45)
 print(p.stdout+p.stderr);sys.exit(p.returncode)
finally:target.unlink(missing_ok=True)
