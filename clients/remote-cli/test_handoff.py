import io
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid


@unittest.skipUnless(sys.platform == 'win32', 'Windows DPAPI')
class Bridge(unittest.TestCase):
    def test_sync_requires_explicit_thread_and_reads_only_that_thread(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(
            os.environ, LOCALAPPDATA=d, CODEX_THREAD_ID=str(uuid.uuid4())
        ):
            script = Path(d) / 'handoff.py'
            script.write_bytes(Path(__file__).with_name(script.name).read_bytes())
            script.with_suffix('.origin').write_text('https://test.invalid')
            main = runpy.run_path(str(script))['main']
            reads = []
            main.__globals__.update(history=lambda thread: reads.append(thread) or [],
                                    api=lambda *args: self.fail('Unexpected transfer'))
            with patch.object(sys, 'argv', ['bridge', 'sync']), patch.object(sys, 'stderr', io.StringIO()):
                with self.assertRaises(SystemExit) as stopped:
                    main()
                self.assertEqual(stopped.exception.code, 2)
            self.assertFalse((Path(d) / 'CodexWebHandoff').exists())
            self.assertEqual(reads, [])
            target = str(uuid.uuid4())
            with patch.object(sys, 'argv', ['bridge', 'sync', '--thread', target]), patch.object(sys, 'stdout', io.StringIO()):
                main()
            self.assertEqual(reads, [target])

    def test_retry_and_roundtrip(self):
        with tempfile.TemporaryDirectory() as d:
            script = Path(d) / 'handoff.py'
            script.write_bytes(Path(__file__).with_name(script.name).read_bytes())
            script.with_suffix('.origin').write_text('https://test.invalid')
            bridge = runpy.run_path(str(script))
            scope = bridge['main'].__globals__
            calls = []
            turns = [dict(id='1', items=[
                dict(type='userMessage', content=[dict(type='text', text='привет')]),
                dict(type='agentMessage', phase='final_answer', text='ok'),
                dict(type='agentMessage', phase='commentary', text='private'),
                dict(type='reasoning', text='private')])]

            def api(path, body=None):
                if not body:
                    return dict(owner='server', revision=1, next=None)
                calls.append(body)
                if len(calls) == 1:
                    raise TimeoutError()
                return dict(threadId='chat', status='queued', revision=2)

            def invoke(*args):
                with patch.object(sys,'argv',['bridge',*args]), patch.object(sys,'stdin',io.StringIO('цель')), patch.object(sys,'stdout',io.StringIO()):
                    bridge['main']()

            scope.update(api=api,history=lambda local: turns)
            with patch.dict(os.environ,LOCALAPPDATA=d,CODEX_THREAD_ID=str(uuid.uuid4())):
                with self.assertRaises(TimeoutError):
                    invoke('push','--project',str(uuid.uuid4()))
                invoke('retry')
                self.assertEqual(calls[0], calls[1])
                self.assertNotIn('private', calls[0]['context'])
                self.assertIn('привет', calls[0]['context'])
                with self.assertRaises(ValueError):
                    invoke('push')
                invoke('watch')
                invoke('pull')
                turns.append(dict(id='watched',items=[]))
                invoke('watch')
                self.assertEqual(len(calls), 3)
                invoke('sync', '--thread', os.environ['CODEX_THREAD_ID'])
                self.assertEqual(len(calls), 4)
                self.assertIn(' · 0 events', calls[-1]['note'])
                invoke('checkpoint')
                self.assertEqual(calls[-1]['revision'],2)
                self.assertIn('цель',calls[-1]['note'])
                invoke('checkpoint')
                turns.append(dict(id='2',items=[]))
                invoke('push')
                self.assertEqual(calls[-1]['revision'],2)
                self.assertEqual(calls[-1]['action'],'return')
                self.assertNotIn('привет',calls[-1]['context'])
                self.assertEqual(len(calls),6)


if __name__ == '__main__':
    unittest.main()
