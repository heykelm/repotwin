from pathlib import Path
import subprocess,tempfile,json,shutil
out=Path('/Users/hmannai/Downloads/repotwin/docs/benchmarks/historical-services-2026-10-30')
m=json.loads((out/'source-metadata.json').read_text());repo=m['source'];before=m['before'];fix=m['fix'];root=Path(tempfile.mkdtemp(prefix='rt-historical-'));base=root/'baseline';base.mkdir()
def show(rev,f):return subprocess.check_output(['git','-C',repo,'show',rev+':'+f])
names=subprocess.check_output(['git','-C',repo,'ls-tree','-r','--name-only',before,'backend/src','backend/__tests__'],text=True).splitlines()
for name in names+['backend/package.json','backend/jest.config.js']:
 rel=name.removeprefix('backend/');p=Path(rel)
 if p.suffix not in ['.js','.mjs','.json']:continue
 if any(x.startswith('.env') for x in p.parts):continue
 dest=base/rel;dest.parent.mkdir(parents=True,exist_ok=True);dest.write_bytes(show(before,name))
reg='__tests__/services/serviceRequestInboxUnread.test.js'
(base/reg).write_bytes(show(fix,'backend/'+reg))
(base/'node_modules').symlink_to('/Users/hmannai/Downloads/nicehub-services/backend/node_modules',target_is_directory=True)
(out/'historical-regression.test.js').write_bytes(show(fix,'backend/'+reg))
(out/'historical-backend.patch').write_bytes(subprocess.check_output(['git','-C',repo,'diff',before,fix,'--','backend/src/services/serviceRequestNotifications.js','backend/src/routes/serviceRequests.js']))
(root/'corrected').mkdir();shutil.copytree(base,root/'corrected',symlinks=True,dirs_exist_ok=True)
for rel in ['src/services/serviceRequestNotifications.js','src/routes/serviceRequests.js']:(root/'corrected'/rel).write_bytes(show(fix,'backend/'+rel))
m.update({'temporaryRoot':str(root),'baseline':str(base),'corrected':str(root/'corrected'),'sourceFileCount':len(list((base/'src').rglob('*.*'))),'sourceBytes':sum(p.stat().st_size for p in (base/'src').rglob('*') if p.is_file())})
(out/'preparation.json').write_text(json.dumps(m,indent=2));print(json.dumps(m,indent=2))
