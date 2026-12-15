#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff b7b4d3e2f1a65bcb6d40431d3b61ed1d563c9dab
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install -v --no-use-pep517 --no-build-isolation -e .

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -rA sklearn/cross_decomposition/tests/test_pls.py sklearn/decomposition/tests/test_fastica.py sklearn/linear_model/tests/test_least_angle.py sklearn/metrics/tests/test_pairwise.py sklearn/preprocessing/tests/test_encoders.py sklearn/utils/tests/test_sparsefuncs.py
: '>>>>> End Test Output'
