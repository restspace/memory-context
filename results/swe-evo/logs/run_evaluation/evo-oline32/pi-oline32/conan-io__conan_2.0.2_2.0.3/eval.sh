#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
export PYTHONPATH=${PYTHONPATH:-}:$(pwd)
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff 8c424def2d50c9c0e951b52f2609abff19cbeeaa
source /opt/miniconda3/bin/activate
conda activate testbed
echo 'cython<3' > /tmp/constraint.txt; export PIP_CONSTRAINT=/tmp/constraint.txt; python -m pip install -r conans/requirements.txt; python -m pip install -r conans/requirements_server.txt; python -m pip install -r conans/requirements_dev.txt 

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -n0 -rA conans/test/functional/command/test_install_deploy.py conans/test/integration/cache/backup_sources_test.py conans/test/integration/cache/download_cache_test.py conans/test/integration/command/export/export_test.py conans/test/integration/command/export_pkg_test.py conans/test/integration/command/install/install_update_test.py conans/test/integration/command/remote_test.py conans/test/integration/command/remove_test.py conans/test/integration/command/source_test.py conans/test/integration/command_v2/custom_commands_test.py conans/test/integration/command_v2/test_cache_clean.py conans/test/integration/command_v2/test_cache_integrity.py conans/test/integration/configuration/test_profile_priority.py conans/test/integration/editable/transitive_editable_test.py conans/test/integration/environment/test_env.py conans/test/integration/extensions/test_plugin_cmd_wrapper.py conans/test/integration/options/options_test.py conans/test/integration/py_requires/python_requires_test.py conans/test/integration/test_source_download_password.py conans/test/integration/toolchains/cmake/test_cmaketoolchain.py conans/test/unittests/client/build/cpp_std_flags_test.py conans/test/unittests/client/profile_loader/profile_loader_test.py conans/test/unittests/model/test_conf.py conans/test/unittests/tools/cmake/test_cmakedeps.py conans/test/unittests/tools/files/test_downloads.py conans/test/utils/mocks.py conans/test/utils/tools.py
: '>>>>> End Test Output'
