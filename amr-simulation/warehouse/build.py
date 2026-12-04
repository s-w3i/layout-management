"""Build the original DRAM core as a small Python extension."""
from pathlib import Path
import subprocess
import sysconfig
import pybind11

ROOT=Path(__file__).resolve().parents[1]

def build():
    target=ROOT/'warehouse'/('_dram'+sysconfig.get_config_var('EXT_SUFFIX'))
    subprocess.run(['g++','-O3','-shared','-std=c++20','-fPIC',
        '-I'+pybind11.get_include(),'-I'+sysconfig.get_path('include'),'-I'+str(ROOT/'DRAM/include'),
        str(ROOT/'warehouse/dram_native.cpp'),str(ROOT/'DRAM/src/plan_ctrl.cpp'),str(ROOT/'DRAM/src/solver.cpp'),
        '-o',str(target)],check=True)
    print(target)

if __name__=='__main__':build()
