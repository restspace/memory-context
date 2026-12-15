#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff fc5d3c182c08a02b6257652654c62b723c854671
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install --upgrade pip wheel GitPython; python -m pip install "cython<3.0.0" && python -m pip install --no-build-isolation pyyaml==5.4.1; python -m pip install git+https://github.com/iterative/mock-ssh-server.git || true; python -m pip install -r tests/requirements.txt || true; python -m pip install -r test-requirements.txt || true; python -m pip install -e ".[tests,dev,all_remotes,all,testing]"; python -m pip install "numpy<=1.20"; python -m pip install "pytest<8";

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -rA tests/conftest.py tests/func/test_data_cloud.py tests/func/test_import_url.py tests/func/test_output.py tests/func/test_remote.py tests/func/test_repro.py tests/func/test_s3.py tests/func/test_tree.py tests/func/test_update.py tests/unit/command/test_imp_url.py tests/unit/dependency/test_hdfs.py tests/unit/output/test_hdfs.py tests/unit/remote/ssh/test_pool.py tests/unit/test_path_info.py tests/unit/test_stage.py
: '>>>>> End Test Output'
