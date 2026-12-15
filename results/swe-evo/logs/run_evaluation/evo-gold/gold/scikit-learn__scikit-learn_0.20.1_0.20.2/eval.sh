#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff 55bf5d93e5674f13a1134d93a11fd0cd11aabcd1
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install -v --no-use-pep517 --no-build-isolation -e .

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -rA doc/testimonials/testimonials.rst sklearn/compose/tests/test_column_transformer.py sklearn/decomposition/tests/test_pca.py sklearn/linear_model/tests/test_logistic.py sklearn/metrics/tests/test_pairwise.py sklearn/model_selection/tests/test_split.py sklearn/neighbors/tests/test_dist_metrics.py sklearn/utils/testing.py sklearn/utils/tests/test_validation.py
: '>>>>> End Test Output'
