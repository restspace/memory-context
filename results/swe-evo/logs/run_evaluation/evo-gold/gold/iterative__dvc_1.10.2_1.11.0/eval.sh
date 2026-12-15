#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff c989b28eae536f08767d3cb32e790187d63a581b
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install --upgrade pip wheel GitPython; python -m pip install "cython<3.0.0" && python -m pip install --no-build-isolation pyyaml==5.4.1; python -m pip install git+https://github.com/iterative/mock-ssh-server.git || true; python -m pip install -r tests/requirements.txt || true; python -m pip install -r test-requirements.txt || true; python -m pip install -e ".[tests,dev,all_remotes,all,testing]"; python -m pip install "numpy<=1.20"; python -m pip install "pytest<8";

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -rA tests/func/experiments/test_checkpoints.py tests/func/experiments/test_diff.py tests/func/experiments/test_experiments.py tests/func/experiments/test_gc.py tests/func/experiments/test_show.py tests/func/params/test_diff.py tests/func/test_add.py tests/func/test_api.py tests/func/test_checkout.py tests/func/test_dvcfile.py tests/func/test_import_url.py tests/func/test_init.py tests/func/test_repo.py tests/func/test_run_single_stage.py tests/func/test_scm.py tests/func/test_stage.py tests/func/test_stage_load.py tests/func/test_stage_resolver.py tests/func/test_stage_resolver_error_msg.py tests/remotes/__init__.py tests/unit/command/test_experiments.py tests/unit/command/test_repro.py tests/unit/remote/test_base.py tests/unit/repo/test_repo.py tests/unit/scm/test_git.py tests/unit/test_context.py tests/unit/tree/test_base.py tests/unit/utils/test_utils.py
: '>>>>> End Test Output'
