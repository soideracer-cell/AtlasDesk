import os
import sys
import time
import zipfile

import uno


pipe, action, *paths = sys.argv[1:]
local = uno.getComponentContext()
resolver = local.ServiceManager.createInstanceWithContext('com.sun.star.bridge.UnoUrlResolver', local)
deadline = time.monotonic() + (3 if action == 'terminate' else 40)
while True:
    try:
        remote = resolver.resolve(f'uno:pipe,name={pipe};urp;StarOffice.ComponentContext')
        break
    except Exception:
        if time.monotonic() >= deadline:
            raise
        time.sleep(0.2)

desktop = remote.ServiceManager.createInstanceWithContext('com.sun.star.frame.Desktop', remote)
if action == 'terminate':
    desktop.terminate()
    sys.exit(0)

path = paths[0]
expected = os.path.normcase(path)
while True:
    documents = desktop.getComponents().createEnumeration()
    document = None
    while documents.hasMoreElements():
        item = documents.nextElement()
        if hasattr(item, 'getURL') and item.getURL():
            if os.path.normcase(uno.fileUrlToSystemPath(item.getURL())) == expected:
                document = item
                break
    if document is not None:
        break
    if time.monotonic() >= deadline:
        raise RuntimeError(f'AtlasDesk did not open {path}')
    time.sleep(0.2)

marker = 'AtlasDesk external copy verification'
if action == 'hold':
    assert not document.isReadonly(), 'Expected an editable copy'
    sys.exit(0)
try:
    assert document.isReadonly() == (action == 'read'), 'Unexpected read-only state'
    if action == 'read':
        sys.exit(0)
    if path.lower().endswith('.docx'):
        document.Text.insertString(document.Text.createTextCursor(), marker, False)
    elif path.lower().endswith('.xlsx'):
        document.Sheets[0].getCellRangeByName('A4').String = marker
    elif path.lower().endswith('.pptx'):
        shape = document.createInstance('com.sun.star.drawing.TextShape')
        document.DrawPages[0].add(shape)
        shape.setPosition(uno.createUnoStruct('com.sun.star.awt.Point', 1000, 1000))
        shape.setSize(uno.createUnoStruct('com.sun.star.awt.Size', 12000, 1600))
        shape.String = marker
    if action == 'save':
        document.store()
        with zipfile.ZipFile(path) as saved:
            assert any(marker.encode() in saved.read(name) for name in saved.namelist()
                       if name.endswith('.xml')), 'Saved file did not contain the edit'
finally:
    document.setModified(False)
    document.close(True)
