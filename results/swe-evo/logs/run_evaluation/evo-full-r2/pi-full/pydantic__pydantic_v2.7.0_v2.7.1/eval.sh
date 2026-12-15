#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff 7af856a1098406aea84bcadfd0f3de6b7901526c
source /opt/miniconda3/bin/activate
conda activate testbed
export PATH="$HOME/.local/bin:$PATH"; pdm add pre-commit; make install;

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -rA --tb=short -vv -o console_output_style=classic --no-header tests/test_construction.py tests/test_discriminated_union.py tests/test_json_schema.py tests/test_main.py tests/test_networks.py tests/test_root_model.py tests/test_types.py
: '>>>>> End Test Output'
