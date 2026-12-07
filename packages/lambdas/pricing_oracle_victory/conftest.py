"""pytest configuration — ensures the pricing_oracle_victory package root is on sys.path."""

import os
import sys

# Add the pricing_oracle_victory directory to sys.path so tests can import
# config, models, output etc.
sys.path.insert(0, os.path.dirname(__file__))
