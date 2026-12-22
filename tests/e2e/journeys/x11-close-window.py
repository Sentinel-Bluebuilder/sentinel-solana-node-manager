#!/usr/bin/env python3
"""Asks an X11 window to close the way its title bar X does (WM_DELETE_WINDOW), with no window manager needed.
Usage: x11-close-window.py <exact window title> [--list]. Exit 0 = sent to >= 1 window, 2 = no window with that title."""
import ctypes, ctypes.util, sys

title = sys.argv[1].encode()
x = ctypes.cdll.LoadLibrary(ctypes.util.find_library('X11') or 'libX11.so.6')
x.XOpenDisplay.restype = ctypes.c_void_p
x.XOpenDisplay.argtypes = [ctypes.c_char_p]
x.XDefaultRootWindow.restype = ctypes.c_ulong
x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
x.XInternAtom.restype = ctypes.c_ulong
x.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
x.XQueryTree.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong),
                         ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)), ctypes.POINTER(ctypes.c_uint)]
class TextProperty(ctypes.Structure):
    _fields_ = [('value', ctypes.c_void_p), ('encoding', ctypes.c_ulong), ('format', ctypes.c_int), ('nitems', ctypes.c_ulong)]

x.XGetWMName.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(TextProperty)]
x.XFree.argtypes = [ctypes.c_void_p]
x.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.c_void_p]
x.XFlush.argtypes = [ctypes.c_void_p]
x.XCloseDisplay.argtypes = [ctypes.c_void_p]

class ClientMessage(ctypes.Structure):
    _fields_ = [('type', ctypes.c_int), ('serial', ctypes.c_ulong), ('send_event', ctypes.c_int), ('display', ctypes.c_void_p),
                ('window', ctypes.c_ulong), ('message_type', ctypes.c_ulong), ('format', ctypes.c_int), ('data', ctypes.c_long * 5)]

class XEvent(ctypes.Union):
    _fields_ = [('xclient', ClientMessage), ('pad', ctypes.c_long * 24)]

d = x.XOpenDisplay(None)
if not d:
    sys.exit('cannot open the X display')
protocols = x.XInternAtom(d, b'WM_PROTOCOLS', 0)
delete = x.XInternAtom(d, b'WM_DELETE_WINDOW', 0)

def windows(w):
    root, parent, kids, n = ctypes.c_ulong(), ctypes.c_ulong(), ctypes.POINTER(ctypes.c_ulong)(), ctypes.c_uint()
    if not x.XQueryTree(d, w, ctypes.byref(root), ctypes.byref(parent), ctypes.byref(kids), ctypes.byref(n)):
        return
    found = [kids[i] for i in range(n.value)]
    if kids:
        x.XFree(kids)
    for k in found:
        yield k
        yield from windows(k)

sent = 0
for w in windows(x.XDefaultRootWindow(d)):
    prop = TextProperty()
    if x.XGetWMName(d, w, ctypes.byref(prop)) and prop.value:
        # WM_NAME may be STRING or UTF8_STRING: for a plain ASCII title both are the same bytes.
        name = ctypes.string_at(prop.value, prop.nitems)
        x.XFree(prop.value)
        match = name == title
        if '--list' in sys.argv:
            print(hex(w), name)
        if match:
            ev = XEvent()
            ev.xclient.type = 33  # ClientMessage
            ev.xclient.window = w
            ev.xclient.message_type = protocols
            ev.xclient.format = 32
            ev.xclient.data[0] = delete
            ev.xclient.data[1] = 0  # CurrentTime
            x.XSendEvent(d, w, 0, 0, ctypes.byref(ev))
            sent += 1
x.XFlush(d)
x.XCloseDisplay(d)
print(f'WM_DELETE_WINDOW sent to {sent} window(s) titled {title.decode()!r}')
sys.exit(0 if sent else 2)
