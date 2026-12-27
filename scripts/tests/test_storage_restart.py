import pathlib
import shutil
import subprocess
import tempfile
import unittest


class GuardRestart(unittest.TestCase):
    def test_recovery_follows_only_own_low_space_stop(self):
        src = pathlib.Path(__file__).resolve().parents[1] / "storage-enforce.sh"
        bash = pathlib.Path("C:/Program Files/Git/bin/bash.exe")
        with tempfile.TemporaryDirectory() as tmp:
            work = pathlib.Path(tmp)
            code = src.read_text().replace("${EUID:-$(id -u)}", "0").replace(
                "/run/codex-web-ui-guard-${service_user}", "."
            ).replace("/usr/local/libexec/codex-web-ui-storage-guard", "guard")
            (work / "check").write_text(code, newline="\n")
            harness = """
guard(){ return "$rc_test"; }
systemctl(){
 case "$1" in
   stop) echo inactive > state;;
   start) echo active > state;;
   is-active) grep -qx active state;;
   is-enabled) return 0;;
   show) if [[ $3 == ActiveState ]]; then cat state; else cat stamp; fi;;
   *) exit 99;;
 esac
}
export -f systemctl guard
export rc_test
set -e
echo 111 > stamp
echo inactive > state
rc_test=0; bash check api; grep -qx inactive state
echo active > state
rc_test=75; ! bash check api; grep -qx inactive state
rc_test=0; bash check api; grep -qx inactive state
bash check api; grep -qx active state
rc_test=75; ! bash check api; echo 222 > stamp
rc_test=0; bash check api; bash check api; grep -qx inactive state
echo active > state
rc_test=1; ! bash check api
rc_test=0; bash check api; bash check api; grep -qx inactive state
"""
            subprocess.run([str(bash) if bash.exists() else shutil.which("bash"), "-c", harness],
                           cwd=work, check=True)
