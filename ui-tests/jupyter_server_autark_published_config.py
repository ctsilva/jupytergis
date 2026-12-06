"""Configure a loopback-only Galata server for the published Autark smoke tests."""

import os
from pathlib import Path

from jupyterlab.galata import configure_jupyter_server

configure_jupyter_server(c)  # noqa: F821
run = Path(os.environ["JGIS_AUTARK_PUBLISHED_RUN"])
c.ServerApp.ip = "127.0.0.1"  # noqa: F821
c.ServerApp.port = int(os.environ["JGIS_AUTARK_PUBLISHED_PORT"])  # noqa: F821
c.ServerApp.root_dir = str(run / "documents")  # noqa: F821
c.LabApp.collaborative = True  # noqa: F821
c.LabApp.workspaces_dir = str(run / "workspaces")  # noqa: F821
c.FileContentsManager.delete_to_trash = False  # noqa: F821
galata_extensions = c.LabServerApp.extra_labextensions_path  # noqa: F821
c.LabServerApp.extra_labextensions_path = [  # noqa: F821
    str(run / "labextensions"),
    galata_extensions,
]
