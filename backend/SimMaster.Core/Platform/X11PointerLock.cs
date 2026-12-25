using System.Runtime.InteropServices;

namespace SimMaster.Core.Platform;

// Keep event delivery on Avalonia's own connection. A second XGrabPointer would steal it.
internal sealed class X11PointerLock : IDisposable
{
    private const string X11 = "libX11.so.6";
    private const string XFixes = "libXfixes.so.3";
    private readonly IntPtr _display;
    private readonly IntPtr _root;
    private readonly bool _canConfine;
    private readonly IntPtr[] _barriers = new IntPtr[4];
    private (int X, int Y, int Width, int Height) _bounds;

    private X11PointerLock(IntPtr display)
    {
        _display = display;
        _root = XDefaultRootWindow(display);
        int major = 5, minor = 0;
        try { _canConfine = XFixesQueryVersion(display, ref major, ref minor) != 0 && major >= 5; }
        catch (Exception e) when (e is DllNotFoundException or EntryPointNotFoundException) { }
    }

    public static X11PointerLock? Open()
    {
        if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("DISPLAY"))) return null;
        try
        {
            var display = XOpenDisplay(IntPtr.Zero);
            return display == IntPtr.Zero ? null : new X11PointerLock(display);
        }
        catch (DllNotFoundException) { return null; }
    }

    public bool Query(out int x, out int y) =>
        XQueryPointer(_display, _root, out _, out _, out x, out y, out _, out _, out _) != 0;

    public bool Center(IntPtr window, out int x, out int y)
    {
        x = y = 0;
        if (XGetGeometry(_display, window, out _, out _, out _, out int width, out int height, out _, out _) == 0
            || width < 2 || height < 2
            || XTranslateCoordinates(_display, window, _root, 0, 0, out int left, out int top, out _) == 0)
            return false;
        if (_canConfine && _bounds != (left, top, width, height))
        {
            RemoveBarriers();
            _bounds = (left, top, width, height);
            int right = left + width, bottom = top + height;
            _barriers[0] = Barrier(left, top, right, top);
            _barriers[1] = Barrier(left, bottom, right, bottom);
            _barriers[2] = Barrier(left, top, left, bottom);
            _barriers[3] = Barrier(right, top, right, bottom);
        }
        x = left + width / 2;
        y = top + height / 2;
        XWarpPointer(_display, IntPtr.Zero, window, 0, 0, 0, 0, width / 2, height / 2);
        XFlush(_display);
        return true;
    }

    private IntPtr Barrier(int x1, int y1, int x2, int y2) =>
        XFixesCreatePointerBarrier(_display, _root, x1, y1, x2, y2, 0, 0, IntPtr.Zero);

    private void RemoveBarriers()
    {
        foreach (var barrier in _barriers)
            if (barrier != IntPtr.Zero) XFixesDestroyPointerBarrier(_display, barrier);
        Array.Clear(_barriers);
    }

    public void Dispose()
    {
        RemoveBarriers();
        XCloseDisplay(_display);
    }

    [DllImport(X11)] private static extern IntPtr XOpenDisplay(IntPtr name);
    [DllImport(X11)] private static extern int XCloseDisplay(IntPtr display);
    [DllImport(X11)] private static extern IntPtr XDefaultRootWindow(IntPtr display);
    [DllImport(X11)] private static extern int XFlush(IntPtr display);
    [DllImport(X11)] private static extern int XQueryPointer(IntPtr display, IntPtr window, out IntPtr root,
        out IntPtr child, out int x, out int y, out int localX, out int localY, out uint mask);
    [DllImport(X11)] private static extern int XGetGeometry(IntPtr display, IntPtr window, out IntPtr root,
        out int x, out int y, out int width, out int height, out int border, out int depth);
    [DllImport(X11)] private static extern int XTranslateCoordinates(IntPtr display, IntPtr window, IntPtr dest,
        int x, int y, out int destX, out int destY, out IntPtr child);
    [DllImport(X11)] private static extern int XWarpPointer(IntPtr display, IntPtr source, IntPtr dest,
        int left, int top, int width, int height, int x, int y);
    [DllImport(XFixes)] private static extern int XFixesQueryVersion(IntPtr display, ref int major, ref int minor);
    [DllImport(XFixes)] private static extern IntPtr XFixesCreatePointerBarrier(IntPtr display, IntPtr window,
        int x1, int y1, int x2, int y2, int directions, int count, IntPtr devices);
    [DllImport(XFixes)] private static extern void XFixesDestroyPointerBarrier(IntPtr display, IntPtr barrier);
}
