#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff 02daaf391afa31fed3c04413049eece6579b227c
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install --upgrade pip wheel GitPython; python -m pip install "cython<3.0.0" && python -m pip install --no-build-isolation pyyaml==5.4.1; python -m pip install git+https://github.com/iterative/mock-ssh-server.git || true; python -m pip install -r tests/requirements.txt || true; python -m pip install -r test-requirements.txt || true; python -m pip install -e ".[tests,dev,all_remotes,all,testing]"; python -m pip install "numpy<=1.20"; python -m pip install "pytest<8";

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -rA tests/func/remote/test_local.py tests/func/test_add.py tests/func/test_api.py tests/func/test_cache.py tests/func/test_checkout.py tests/func/test_data_cloud.py tests/func/test_diff.py tests/func/test_external_repo.py tests/func/test_gc.py tests/func/test_import.py tests/func/test_remote.py tests/func/test_remove.py tests/func/test_repro.py tests/func/test_run.py tests/func/test_unprotect.py tests/func/test_version.py tests/unit/remote/test_local.py tests/unit/test_path_info.py
: '>>>>> End Test Output'
