#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff 4762c38ff77f7696eb586a464dd4b2e2a2344c3b
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install --upgrade pip wheel GitPython; python -m pip install "cython<3.0.0" && python -m pip install --no-build-isolation pyyaml==5.4.1; python -m pip install git+https://github.com/iterative/mock-ssh-server.git || true; python -m pip install -r tests/requirements.txt || true; python -m pip install -r test-requirements.txt || true; python -m pip install -e ".[tests,dev,all_remotes,all,testing]"; python -m pip install "numpy<=1.20"; python -m pip install "pytest<8";

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -rA tests/__init__.py tests/conftest.py tests/dir_helpers.py tests/func/experiments/test_experiments.py tests/func/experiments/test_remote.py tests/func/experiments/test_show.py tests/func/machine/__init__.py tests/func/machine/test_machine_config.py tests/func/machine/test_machine_status.py tests/func/metrics/test_diff.py tests/func/metrics/test_show.py tests/func/objects/db/test_index.py tests/func/params/test_show.py tests/func/plots/test_show.py tests/func/test_add.py tests/func/test_checkout.py tests/func/test_data_cloud.py tests/func/test_external_repo.py tests/func/test_gc.py tests/func/test_import_url.py tests/func/test_install.py tests/func/test_lockfile.py tests/func/test_ls.py tests/func/test_move.py tests/func/test_odb.py tests/func/test_remote.py tests/func/test_repo_index.py tests/func/test_repro.py tests/func/test_run_single_stage.py tests/func/test_scm.py tests/func/test_stage.py tests/func/test_state.py tests/func/test_update.py tests/func/test_version.py tests/remotes/__init__.py tests/remotes/gdrive.py tests/remotes/git_server.py tests/remotes/s3.py tests/unit/command/test_compat_flag.py tests/unit/command/test_experiments.py tests/unit/command/test_machine.py tests/unit/command/test_metrics.py tests/unit/command/test_params.py tests/unit/fs/test_dvc.py tests/unit/fs/test_repo.py tests/unit/objects/db/test_local.py tests/unit/objects/test_tree.py tests/unit/output/test_local.py tests/unit/render/test_render.py tests/unit/render/test_vega.py tests/unit/scm/test_git.py tests/unit/test_compare.py tests/unit/test_dvcfile.py tests/unit/test_info.py tests/unit/test_pathspec_math.py tests/unit/test_updater.py tests/unit/ui/test_console.py tests/utils/__init__.py tests/utils/httpd.py
: '>>>>> End Test Output'
