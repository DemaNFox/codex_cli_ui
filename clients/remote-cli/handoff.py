"""Windows bridge to the authenticated Codex Web UI task journal."""
import argparse
import ctypes
import re
import sqlite3
import sys
import uuid
import urllib.request
import urllib.error
from pathlib import Path
from keyring.backends.Windows import WinVaultKeyring
import os, subprocess, json
def history(thread):
    p=subprocess.Popen([str(Path(os.environ['APPDATA']) / 'npm/codex.cmd'),'app-server'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
    import threading
    timer=threading.Timer(45,p.kill)
    timer.start()
    try:
        def rpc(i,method,params):
            msg=dict(method=method,params=params)
            if i: msg['id']=i
            p.stdin.write((json.dumps(msg)+'\n').encode())
            p.stdin.flush()
            if i:
                for line in p.stdout:
                    r=json.loads(line)
                    if r.get('id')==i and 'method' not in r:
                        if 'result' not in r: raise ValueError('Desktop thread unavailable')
                        return r['result']
                raise ValueError('Desktop app-server unavailable')
        rpc(1,'initialize',dict(clientInfo=dict(name='desktop_bridge',version='1.0.0')))
        rpc(None,'initialized',{})
        if thread is None:
            return rpc(2,'thread/list',dict(limit=100,sortKey='updated_at',archived=False,sourceKinds=['vscode','cli']))['data']
        return rpc(2,'thread/read',dict(threadId=thread,includeTurns=True))['thread']['turns']
    finally:
        timer.cancel()
        p.stdin.close()
        p.stdout.close()
        try: p.wait(timeout=3)
        except subprocess.TimeoutExpired: p.kill()

BASE = Path(__file__).with_suffix('.origin').read_text(encoding='utf-8').strip() + '/api/desktop'
if not re.fullmatch(r'https://[a-zA-Z0-9.-]+(?::[0-9]{1,5})?/api/desktop',BASE):
    raise ValueError('Invalid server origin')
SERVICE = 'Codex Web UI Desktop ' + BASE
ACCOUNT = 'handoff'


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError('Redirect refused')


def api(path='', body=None):
    token = WinVaultKeyring().get_password(SERVICE, ACCOUNT)
    if not token:
        raise ValueError('Missing Windows handoff key')
    request = urllib.request.Request(BASE + path,
        None if body is None else json.dumps(body, ensure_ascii=False).encode(),
        {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=55) as response:
            return json.load(response)['data']
    except urllib.error.HTTPError as err:
        code = re.search(rb'"(?:code|error)"\s*:\s*"([A-Z_]+)"', err.read(4096))
        raise ValueError(str(err.code) + ' ' + (code[1].decode() if code else 'rejected')) from None


def seal(data, decrypt=False):
    # Only a pending request is retained, protected by Windows user DPAPI.
    class Blob(ctypes.Structure):
        _fields_ = [('size', ctypes.c_ulong), ('ptr', ctypes.c_void_p)]
    buf = ctypes.create_string_buffer(data)
    src = Blob(len(data), ctypes.addressof(buf))
    out = Blob()
    fn = ctypes.windll.crypt32.CryptUnprotectData if decrypt else ctypes.windll.crypt32.CryptProtectData
    if not fn(ctypes.byref(src), None, None, None, None, 1, ctypes.byref(out)):
        raise ValueError('DPAPI unavailable')
    try:
        return ctypes.string_at(out.ptr, out.size)
    finally:
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(out.ptr))


def visible(turns, cursor):
    result = []
    ready = not cursor
    for turn in turns:
        if not ready:
            ready = turn['id'] == cursor
            continue
        for item in turn['items']:
            if item['type'] == 'userMessage':
                text = '\n'.join(c['text'] for c in item['content'] if c['type'] == 'text')
                if text and not text.lstrip().startswith(('# AGENTS.md instructions', '<environment_context>', '<app-context>')):
                    result.append(['user', text])
            elif item['type'] == 'agentMessage' and item.get('phase') == 'final_answer':
                result.append(['assistant', item['text']])
    if not ready:
        raise ValueError('Missing local cursor. Reconcile and use --summary.')
    return result


def show(obj):
    print(json.dumps(obj, ensure_ascii=False))



def logger(db, local, args):
    import time
    import hashlib
    import datetime
    now = int(time.time())
    db.executescript("""
    CREATE TABLE IF NOT EXISTS watched(local TEXT PRIMARY KEY, updated INTEGER);
    CREATE TABLE IF NOT EXISTS snapshots(
        id INTEGER PRIMARY KEY, local TEXT, stamp INTEGER, digest TEXT,
        content BLOB, sent INTEGER DEFAULT 0, UNIQUE(local,digest));
    CREATE TABLE IF NOT EXISTS scan(id INTEGER PRIMARY KEY, stamp INTEGER);
    """)
    if args.cmd == 'history':
        rows = db.execute('SELECT content FROM snapshots WHERE local=? ORDER BY id DESC LIMIT 60',(local,))
        return show([json.loads(seal(row[0],True)) for row in rows])
    if args.cmd != 'sync' and not local:
        raise ValueError('Run inside Codex Desktop')
    db.execute("CREATE TABLE IF NOT EXISTS pinned(local TEXT PRIMARY KEY, expires INTEGER)")
    db.execute("DELETE FROM pinned WHERE expires<?",(now,))
    if local:
        db.execute('INSERT OR IGNORE INTO watched VALUES(?,0)',(local,))
        if args.cmd in ('watch','checkpoint'):
            db.execute("INSERT OR REPLACE INTO pinned VALUES(?,?)",(local,now+86400))
    db.commit()
    seen = dict(db.execute('SELECT local,updated FROM watched'))
    links = {k:(r,v) for k,r,v in db.execute('SELECT local,remote,revision FROM links WHERE revision>0')}
    selected = {}
    if args.cmd == 'sync':
        since = db.execute('SELECT stamp FROM scan WHERE id=1').fetchone()
        since = since[0]-60 if since else now-300
        for item in history(None):
            if item['updatedAt']>=since and item['updatedAt']>seen.get(item['id'],0):
                selected[item['id']]=item['updatedAt']
        pinned={r[0] for r in db.execute("SELECT local FROM pinned")}
        for tid in {*links,*pinned,*([local] if local else [])}:
            selected.setdefault(tid,now)
        for tid in list(seen):
            if tid not in selected and seen[tid]>=now-600 and seen[tid]<now-90:
                selected[tid]=seen[tid]
    else:
        selected[local]=now
    saved=failed=sent=0
    for tid,stamp in selected.items():
        try:
            if args.cmd=='checkpoint':
                text=sys.stdin.read().strip()
                if sensitive(text):
                    raise ValueError('Possible secret')
                if not text or len(text.encode('utf-16-le'))>7400:
                    raise ValueError('Checkpoint required (1–3700 UTF-16 units)')
                data=dict(stage='checkpoint',text=text)
            else:
                turns=history(tid)
                if not turns:
                    continue
                t=turns[-1]
                visible_text=visible([t],None)
                # Only public messages, never raw tool or reasoning items.
                text='\n'.join(role+' '+msg[:800] for role,msg in visible_text[-3:])
                if sensitive(text):
                    text='[redacted]'
                data=dict(stage=t.get('status','unknown'),turn=t['id'],text=text,
                          events=len(t.get('items',[])))
            digest=hashlib.sha256(json.dumps(data,sort_keys=True).encode()).hexdigest()
            data['at']=datetime.datetime.now(datetime.timezone.utc).isoformat()
            record=seal(json.dumps(data).encode())
            cursor=db.execute('INSERT OR IGNORE INTO snapshots(local,stamp,digest,content,sent) VALUES(?,?,?,?,?)',(tid,now,digest,record,0 if tid in links else 1))
            saved+=cursor.rowcount
            db.execute('INSERT OR REPLACE INTO watched VALUES(?,?)',(tid,stamp))
            db.execute('DELETE FROM snapshots WHERE local=? AND id<=(SELECT id FROM snapshots WHERE local=? ORDER BY id DESC LIMIT 1 OFFSET 60)',(tid,tid))
            db.commit()
        except (OSError,ValueError,KeyError,IndexError):
            if args.cmd!='sync':
                raise
            failed+=1
    if args.cmd=='sync' and not failed:
        db.execute('INSERT OR REPLACE INTO scan VALUES(1,?)',(now,))
        db.commit()
    for tid,(remote,rev) in links.items():
        if args.cmd!='sync' and tid!=local:
            continue
        for ident,digest,content in db.execute('SELECT id,digest,content FROM snapshots WHERE local=? AND sent=0 ORDER BY id LIMIT 12',(tid,)).fetchall():
            try:
                data=json.loads(seal(content,True))
                # Auto sync transmits operational metadata only. Text requires a deliberate checkpoint.
                note=data['stage']+' · '+data['at']
                if data['stage']=='checkpoint':
                    if sensitive(data['text']):
                        raise ValueError('Possible secret')
                    note+='\n'+data['text']
                else:
                    note+=' · '+str(data['events'])+' events'
                api('/'+remote+'/progress',dict(revision=rev,receipt=digest,note=note))
                db.execute('UPDATE snapshots SET sent=1 WHERE id=?',(ident,))
                db.commit()
                sent+=1
            except (OSError,ValueError):
                failed+=1
                break
    show(dict(saved=saved,sent=sent,failed=failed))
    if failed:
        raise ValueError('Some checkpoints unavailable. Retry sync.')


def sensitive(context):
    return re.search(r'cwx_[a-z0-9-]{36}\.|-----BEGIN [A-Z ]*PRIVATE KEY|sk-[A-Za-z0-9_-]{24,}|Bearer\s+[A-Za-z0-9._-]{20,}|(?:password|token|secret)\s*[:=]\s*\S{8,}',context,re.I)

def main():
    cli = argparse.ArgumentParser()
    cli.add_argument('cmd', choices=['list','status','pull','push','retry','preview','context','sync','watch','history','checkpoint'])
    cli.add_argument('target', nargs='?', help='server thread ID')
    cli.add_argument('--project', help='registered project ID for first push')
    cli.add_argument('--summary', action='store_true', help='send only the reviewed checkpoint from stdin')
    cli.add_argument('--thread', default=os.getenv('CODEX_THREAD_ID'))
    cli.add_argument('--after', type=int, default=0)
    args = cli.parse_args()
    if args.cmd == 'list':
        return show(api())
    local = str(uuid.UUID(args.thread)) if args.thread else None
    root = Path(os.environ['LOCALAPPDATA']) / 'CodexWebHandoff'
    root.mkdir(exist_ok=True)
    db = sqlite3.connect(root/'links.sqlite', timeout=2)
    try:
        return transfer(db, local, args)
    finally:
        db.close()


def transfer(db, local, args):
    db.execute('CREATE TABLE IF NOT EXISTS links(local TEXT PRIMARY KEY, remote TEXT UNIQUE, revision INTEGER, cursor TEXT)')
    db.execute('CREATE TABLE IF NOT EXISTS pending(local TEXT PRIMARY KEY, request BLOB)')
    if args.cmd in ('sync','watch','history','checkpoint'):
        return logger(db,local,args)
    db.execute('BEGIN IMMEDIATE')
    row = db.execute('SELECT remote,revision,cursor FROM links WHERE local=?',(local,)).fetchone()
    target = args.target or (row and row[0])
    if target and not re.fullmatch('[a-zA-Z0-9_-]{1,128}', target):
        raise ValueError('Invalid thread')
    path = '/' + target if target else ''
    if args.cmd in ('status','context'):
        if not path:
            raise ValueError('Specify a server thread')
        snap = api(path)
        if args.cmd == 'status':
            return show(snap)
        if not row or target!=row[0] or row[1]!=snap['revision']:
            raise ValueError('Checkout required')
        return show(api(path+'?revision='+str(row[1])+'&after='+str(args.after)))
    if not local:
        raise ValueError('Run in Desktop or supply --thread UUID')
    pending = db.execute('SELECT request FROM pending WHERE local=?',(local,)).fetchone()
    if pending:
        if args.cmd!='retry':
            raise ValueError('Unconfirmed transfer. Run retry for the exact same request.')
        path, body, cursor = json.loads(seal(pending[0],True))
    else:
        if args.cmd=='retry':
            raise ValueError('No pending transfer')
        key = str(uuid.uuid4())
        if row and row[0]!=target:
            raise ValueError('Desktop chat already linked to another task')
        if args.cmd=='pull':
            if not path:
                raise ValueError('Specify server thread or use list')
            previous = db.execute('SELECT local,revision FROM links WHERE remote=? AND local<>?',(target,local)).fetchone()
            if previous:
                raise ValueError('Use linked Desktop chat '+previous[0])
            snap = api(path)
            if snap.get('block'):
                raise ValueError(snap['block'])
            cursor = history(local)[-1]['id']
            if snap['owner']=='pc':
                if not row or row[1]!=snap['revision']:
                    raise ValueError('Already checked out. Verify ownership in Web UI.')
                return download(path,row[1])
            body=dict(action='checkout',note='Desktop checkout',revision=snap['revision'],idempotencyKey=key)
        else:
            note = sys.stdin.read().strip()
            if not note or len(note.encode('utf-16-le'))>8000:
                raise ValueError('Supply checkpoint on stdin (1–4000 UTF-16 units)')
            turns = history(local)
            cursor = turns[-1]['id']
            messages = [] if args.summary else visible(turns,row and row[2])
            context = note+'\n'+json.dumps({'desktop':local,'messages':messages},ensure_ascii=False)
            if sensitive(context):
                raise ValueError('Possible secret. Review and use --summary with a clean checkpoint.')
            if args.cmd=='preview':
                return show({'context':context,'units':len(context.encode('utf-16-le'))//2})
            if len(context.encode('utf-16-le'))>198000:
                raise ValueError('Too long for a single turn. Use a reviewed --summary checkpoint.')
            if row:
                if args.project or not row[1]:
                    raise ValueError('Task already on server. Pull before returning.')
                body=dict(action='return',note=note,context=context,revision=row[1],idempotencyKey=key)
            else:
                if target or not args.project:
                    raise ValueError('First push needs --project UUID. Use pull for an existing chat.')
                body=dict(projectId=str(uuid.UUID(args.project)),requestId=key,context=context)
        db.execute('INSERT INTO pending VALUES(?,?)',(local,seal(json.dumps([path,body,cursor]).encode())))
        db.commit()
        db.execute('BEGIN IMMEDIATE')
        if not db.execute('SELECT 1 FROM pending WHERE local=?',(local,)).fetchone():
            raise ValueError('Transfer already confirmed')
    try:
        result=api(path,body)
    except ValueError as err:
        if re.match(r'^(400|403|404|409|422) ',str(err)) and 'CHECK_REQUIRED' not in str(err) and (not pending or path and str(err).startswith('409 ')):
            db.execute('DELETE FROM pending WHERE local=?',(local,))
            db.commit()
        raise
    remote = path[1:] or result.get('threadId')
    if not remote or (not path and result['status'] not in ('queued','running','completed','awaitingApproval','awaitingInput')):
        raise ValueError('Check server task state before retry: '+str(result.get('status')))
    checkout = body.get('action')=='checkout'
    revision = result['revision'] if checkout else 0
    db.execute('INSERT INTO links VALUES(?,?,?,?) ON CONFLICT(local) DO UPDATE SET revision=excluded.revision,cursor=excluded.cursor',(local,remote,revision,cursor))
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='snapshots'").fetchone():
        db.execute('UPDATE snapshots SET sent=1 WHERE local=?',(local,))
    db.execute('DELETE FROM pending WHERE local=?',(local,))
    db.commit()
    show({'thread':remote,'owner':'pc' if checkout else 'server','status':result.get('status','checkout' if checkout else 'queued')})
    if checkout:
        download(path,revision)


def download(path,revision):
    page=api(path+'?revision='+str(revision)+'&after=0')
    show(page)
    while page['next'] is not None:
        page=api(path+'?revision='+str(revision)+'&after='+str(page['next']))
        if page['messages']:
            show({'messages':page['messages']})


if __name__=='__main__':
    try:
        main()
    except (ValueError, OSError, sqlite3.Error, KeyError, IndexError) as exc:
        sys.exit('Handoff stopped: '+str(exc))
