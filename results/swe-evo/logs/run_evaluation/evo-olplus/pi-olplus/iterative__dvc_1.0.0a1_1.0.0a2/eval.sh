#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff fc42ca721c25bdd24875c999e37fb4f589ecd63c
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install --upgrade pip wheel GitPython; python -m pip install "cython<3.0.0" && python -m pip install --no-build-isolation pyyaml==5.4.1; python -m pip install git+https://github.com/iterative/mock-ssh-server.git || true; python -m pip install -r tests/requirements.txt || true; python -m pip install -r test-requirements.txt || true; python -m pip install -e ".[tests,dev,all_remotes,all,testing]"; python -m pip install "numpy<=1.20"; python -m pip install "pytest<8";

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -rA tests/basic_env.py tests/conftest.py tests/dir_helpers.py tests/func/metrics/test_diff.py tests/func/params/test_diff.py tests/func/plots/__init__.py tests/func/plots/test_diff.py tests/func/plots/test_plots.py tests/func/remote/test_gdrive.py tests/func/remote/test_index.py tests/func/test_add.py tests/func/test_analytics.py tests/func/test_api.py tests/func/test_checkout.py tests/func/test_cli.py tests/func/test_commit.py tests/func/test_config.py tests/func/test_data_cloud.py tests/func/test_diff.py tests/func/test_external_repo.py tests/func/test_gc.py tests/func/test_get.py tests/func/test_ignore.py tests/func/test_import.py tests/func/test_import_url.py tests/func/test_init.py tests/func/test_install.py tests/func/test_lockfile.py tests/func/test_ls.py tests/func/test_move.py tests/func/test_pipeline.py tests/func/test_remote.py tests/func/test_repo.py tests/func/test_repro.py tests/func/test_repro_multistage.py tests/func/test_run_multistage.py tests/func/test_run_single_stage.py tests/func/test_scm.py tests/func/test_stage.py tests/func/test_status.py tests/func/test_tree.py tests/func/test_update.py tests/func/test_utils.py tests/remotes.py tests/unit/command/test_diff.py tests/unit/command/test_metrics.py tests/unit/command/test_params.py tests/unit/command/test_plots.py tests/unit/command/test_repro.py tests/unit/command/test_run.py tests/unit/command/test_update.py tests/unit/remote/ssh/test_connection.py tests/unit/remote/ssh/test_ssh.py tests/unit/remote/test_azure.py tests/unit/remote/test_base.py tests/unit/remote/test_gdrive.py tests/unit/remote/test_gs.py tests/unit/remote/test_http.py tests/unit/remote/test_oss.py tests/unit/remote/test_remote.py tests/unit/remote/test_remote_dir.py tests/unit/remote/test_s3.py tests/unit/repo/plots/__init__.py tests/unit/repo/plots/test_data.py tests/unit/repo/plots/test_diff.py tests/unit/repo/test_repo_tree.py tests/unit/repo/test_tree.py tests/unit/scm/test_git.py tests/unit/stage/test_run.py tests/unit/stage/test_stage.py tests/unit/test_rwlock.py tests/unit/test_updater.py tests/unit/utils/test_fs.py tests/unit/utils/test_http.py tests/utils/__init__.py tests/utils/httpd.py
: '>>>>> End Test Output'
