#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff 22ce95e78b4db2f21d5940cbd8ee656e7e565d15
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install 'numpy<2.0'; python -m pip install --upgrade Cython; python -m pip install -r requirements-dev.txt; python -m pip install -e .

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -n0 -rA modin/experimental/core/execution/native/implementations/hdk_on_native/test/test_dataframe.py modin/test/storage_formats/pandas/test_internals.py
: '>>>>> End Test Output'
