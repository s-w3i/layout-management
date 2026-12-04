#!/usr/bin/env bash
set -euo pipefail
workspace_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$workspace_root"
if [ ! -x .venv/bin/python ]; then python3 -m venv --system-site-packages .venv; fi
.venv/bin/python -m pip install -r warehouse/requirements.txt
mkdir -p .deps/argos .deps/downloads
if [ ! -f .deps/downloads/argos3_simulator-beta59.deb ]; then
    curl -fL --retry 2 'https://drive.usercontent.google.com/download?id=1gnWfCqNmbCQbxNDenp5-ek7P5bvTNgyD&export=download&confirm=t' -o .deps/downloads/argos3_simulator-beta59.deb
fi
printf '%s\n' 'ebf11d76cbba9814ef4993ea2f15659c950e2e359d6480008cfad10373656284  .deps/downloads/argos3_simulator-beta59.deb' | sha256sum -c -
if [ ! -x .deps/argos/usr/bin/argos3 ]; then
    dpkg-deb -x .deps/downloads/argos3_simulator-beta59.deb .deps/argos
    (cd .deps/downloads && apt-get download libfreeimageplus-dev libfreeimageplus3 liblua5.3-dev libqt6core6 libqt6gui6 libqt6widgets6 libqt6opengl6 libqt6openglwidgets6 libqt6dbus6 libqt6network6 libqt6xml6 libqt6printsupport6 libts0 libmd4c0 libdouble-conversion3 libb2-1)
    for package_path in .deps/downloads/lib*.deb; do dpkg-deb -x "$package_path" .deps/argos; done
fi
cmake -S client/externalDependencies/rpclib -B .deps/rpc-build -DCMAKE_INSTALL_PREFIX="$workspace_root/.deps/rpc" -DCMAKE_BUILD_TYPE=Release
cmake --build .deps/rpc-build -j 4
cmake --install .deps/rpc-build
cmake -S server -B server/build -DCMAKE_PREFIX_PATH="$workspace_root/.deps/rpc" -DCMAKE_CXX_FLAGS="-I$workspace_root/.deps/rpc/include" -DCMAKE_EXE_LINKER_FLAGS="-L$workspace_root/.deps/rpc/lib"
cmake --build server/build -j 4
cmake -S client -B client/build -DCMAKE_INSTALL_PREFIX="$workspace_root/.deps/argos/usr" -DARGoS_DIR="$workspace_root/.deps/argos/usr/share/argos3/cmake" -DARGOS_CMAKE_DIR="$workspace_root/.deps/argos/usr/share/argos3/cmake" -DLUA_INCLUDE_DIR="$workspace_root/.deps/argos/usr/include/lua5.3" -DLUA_LIBRARY=/usr/lib/x86_64-linux-gnu/liblua5.3.so.0 -DCMAKE_CXX_FLAGS="-I$workspace_root/.deps/argos/usr/include/x86_64-linux-gnu" -DFREEIMAGE_PLUS_INCLUDE_DIR="$workspace_root/.deps/argos/usr/include" -DFREEIMAGE_PLUS_LIBRARY="$workspace_root/.deps/argos/usr/lib/x86_64-linux-gnu/libfreeimageplus.so"
cmake --build client/build -j 4
.venv/bin/python -m warehouse.build
