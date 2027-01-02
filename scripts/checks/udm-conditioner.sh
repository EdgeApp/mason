#!/usr/bin/env bash
# The UDM conditioner's tests with branch coverage, failing under 90%, on the
# Python that the UDM Pro runs.
source "$(dirname "$0")/lib.sh"

need make
use python 3.13
step make udm-cover
