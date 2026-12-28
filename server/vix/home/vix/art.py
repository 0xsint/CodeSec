"""Everything drawn in code: the underworld backdrop, the portal, and Vix herself."""
import ctypes
import math
import random
import sys

from PySide6.QtCore import QPointF, QRectF, Qt, QTimer
from PySide6.QtGui import QBrush, QColor, QFont, QLinearGradient, QPainter, QPainterPath, QPen, QPixmap, QRadialGradient
from PySide6.QtWidgets import QWidget

PRIMARY, ACCENT, PINK, BG = "#b44dff", "#3d63ff", "#ff5fa8", "#07060e"
SKIN, SKIN2 = QColor("#ecd3f7"), QColor("#d9b4ec")
HAIR, HAIR2, INK, HOODIE = QColor("#3a1f5c"), QColor("#53307f"), QColor("#24123d"), QColor("#1a1230")


def color(c, alpha=1.0):
    q = QColor(c)
    q.setAlphaF(alpha)
    return q


def animations_on():
    """Follow the Windows 'Animation effects' accessibility setting."""
    if sys.platform != "win32":
        return True
    on = ctypes.c_int(1)
    ctypes.windll.user32.SystemParametersInfoW(0x1042, 0, ctypes.byref(on), 0)
    return bool(on.value)


def linear(x1, y1, x2, y2, *stops):
    g = QLinearGradient(x1, y1, x2, y2)
    for i, c in enumerate(stops):
        g.setColorAt(i / (len(stops) - 1), QColor(c))
    return g


def heart(cx, cy, r):
    p = QPainterPath(QPointF(cx, cy + r))
    p.cubicTo(cx - r * 1.5, cy, cx - r * 1.1, cy - r * 1.1, cx - r * 0.4, cy - r * 0.9)
    p.cubicTo(cx - r * 0.1, cy - r * 0.8, cx, cy - r * 0.6, cx, cy - r * 0.45)
    p.cubicTo(cx, cy - r * 0.6, cx + r * 0.1, cy - r * 0.8, cx + r * 0.4, cy - r * 0.9)
    p.cubicTo(cx + r * 1.1, cy - r * 1.1, cx + r * 1.5, cy, cx, cy + r)
    return p


class Underworld(QWidget):
    """Dark backdrop with coloured glows and slowly rising embers."""

    def __init__(self, **kw):
        super().__init__(**kw)
        self.back = None
        self.stamps = [self._stamp(c) for c in (PRIMARY, PINK, ACCENT)]
        self.embers = []
        if animations_on():
            self.embers = [self._spawn(random.random()) for _ in range(34)]
            QTimer(self, interval=50, timeout=self._tick).start()

    @staticmethod
    def _stamp(c):
        pm = QPixmap(64, 64)
        pm.fill(Qt.transparent)
        p = QPainter(pm)
        g = QRadialGradient(32, 32, 32)
        for at, a in ((0, 1), (0.22, 0.9), (0.4, 0.25), (1, 0)):
            g.setColorAt(at, color(c, a))
        p.fillRect(pm.rect(), g)
        p.end()
        return pm

    @staticmethod
    def _spawn(y=1.03):
        return {"x": random.random(), "y": y, "d": random.uniform(6, 22), "v": random.uniform(.0008, .0025),
                "s": random.choices((0, 1, 2), (6, 2, 2))[0], "p": random.uniform(0, 6)}

    def _rect(self, e):
        x = e["x"] * self.width() + math.sin(e["y"] * 14 + e["p"]) * 14
        return QRectF(x - e["d"] / 2, e["y"] * self.height() - e["d"] / 2, e["d"], e["d"])

    def _tick(self):
        for i, e in enumerate(self.embers):
            self.update(self._rect(e).toAlignedRect())
            e["y"] -= e["v"]
            if e["y"] < 0.02:
                e = self.embers[i] = self._spawn()
            self.update(self._rect(e).toAlignedRect())

    def resizeEvent(self, ev):
        w, h = self.width(), self.height()
        self.back = QPixmap(w, h)
        self.back.fill(QColor(BG))
        p = QPainter(self.back)
        m = max(w, h)
        for x, y, r, c, a in ((.95, -.1, .65, ACCENT, .30), (-.1, .4, .6, PRIMARY, .24), (.6, 1.15, .5, PINK, .16)):
            g = QRadialGradient(x * w, y * h, r * m)
            g.setColorAt(0, color(c, a))
            g.setColorAt(1, color(c, 0))
            p.fillRect(0, 0, w, h, g)
        p.end()
        super().resizeEvent(ev)

    def paintEvent(self, ev):
        p = QPainter(self)
        if self.back:
            p.drawPixmap(ev.rect(), self.back, ev.rect())
        for e in self.embers:
            r = self._rect(e)
            if r.intersects(QRectF(ev.rect())):
                p.setOpacity(min(1, e["y"] * 1.2) * 0.75)
                p.drawPixmap(r, self.stamps[e["s"]], QRectF(0, 0, 64, 64))


class GradientText(QWidget):
    def __init__(self, txt, font):
        super().__init__()
        self.txt, self.f = txt, QFont(font)
        self.setFixedHeight(int(self.f.pixelSize() * 1.3))
        self.setAccessibleName(txt)

    def paintEvent(self, _):
        p = QPainter(self)
        p.setRenderHint(QPainter.Antialiasing)
        path = QPainterPath()
        path.addText(0, 0, self.f, self.txt)
        b = path.boundingRect()
        path.translate((self.width() - b.width()) / 2 - b.x(), self.f.pixelSize())
        b = path.boundingRect()
        p.fillPath(path, linear(b.left(), 0, b.right(), 0, PRIMARY, PINK, ACCENT))


class Portal(QWidget):
    """Vix in her summoning portal. set_mood() changes her face."""

    def __init__(self, width=250):
        super().__init__()
        self.setFixedSize(width, int(width * 1.2))
        self.setAccessibleName("Vix, a succubus with violet horns")
        self.mood, self.t, self.blink = "ready", 0, 0
        if animations_on():
            QTimer(self, interval=50, timeout=self._tick).start()

    def set_mood(self, mood):
        self.mood = mood
        self.update()

    def _tick(self):
        self.t += 1
        self.blink = self.blink - 1 if self.blink else (3 if random.random() < 0.015 else 0)
        self.update()

    def paintEvent(self, _):  # drawn on a 200 x 240 canvas
        p = QPainter(self)
        p.setRenderHint(QPainter.Antialiasing)
        p.scale(self.width() / 200, self.width() / 200)
        busy = self.mood in ("thinking", "working", "loading")
        glow = QRadialGradient(100, 118, 104)
        glow.setColorAt(.5, color(PRIMARY, .42 if busy else .28))
        glow.setColorAt(1, color(PRIMARY, 0))
        p.fillRect(QRectF(0, 0, 200, 240), glow)
        p.save()
        p.translate(100, 116)
        p.rotate(self.t * (1.6 if busy else .35))
        p.setPen(QPen(color(PINK, .6), 1.6, Qt.DashLine))
        p.setBrush(Qt.NoBrush)
        p.drawEllipse(QPointF(0, 0), 97, 97)
        p.restore()
        p.translate(0, math.sin(self.t / 20) * 3)
        arch = QPainterPath(QPointF(40, 194))
        arch.lineTo(40, 88)
        arch.cubicTo(40, 8, 160, 8, 160, 88)
        arch.lineTo(160, 194)
        arch.quadTo(160, 208, 146, 208)
        arch.lineTo(54, 208)
        arch.quadTo(40, 208, 40, 194)
        p.fillPath(arch, linear(0, 28, 0, 208, "#26326f", "#3d1c5e"))
        p.save()
        p.setClipPath(arch)
        self._vix(p, busy)
        p.restore()
        p.setPen(QPen(color(PRIMARY, .85), 2))
        p.drawPath(arch)
        p.setPen(Qt.NoPen)
        p.translate(0, math.sin(self.t / 13) * 2)
        p.fillPath(heart(100, 212, 13), color(PINK, .3))
        p.fillPath(heart(100, 212, 10.5), linear(90, 202, 110, 222, PRIMARY, PINK))

    def _vix(self, p, busy):
        t = self.t
        p.setPen(Qt.NoPen)
        p.save()
        p.translate(100, 126 + math.sin(t / (6 if busy else 16)) * 1.5)
        flap = math.sin(t / (4 if busy else 12)) * 5
        for s in (-1, 1):  # little bat wings
            w = QPainterPath(QPointF(s * 20, 48))
            w.quadTo(s * 34, 18 + flap, s * 57, 16 + flap)
            w.quadTo(s * 50, 28 + flap, s * 55, 38 + flap)
            w.quadTo(s * 45, 36 + flap / 2, s * 45, 47 + flap / 2)
            w.quadTo(s * 34, 44, s * 22, 60)
            p.fillPath(w, QColor("#7a35b8"))
        tail = QPainterPath(QPointF(22, 82))  # heart-tipped tail
        sway = math.sin(t / 10) * 4
        tail.cubicTo(52, 84, 30, 62, 47 + sway, 58)
        p.setPen(QPen(QColor("#9a55d8"), 3, Qt.SolidLine, Qt.RoundCap))
        p.drawPath(tail)
        p.setPen(Qt.NoPen)
        p.fillPath(heart(47 + sway, 54, 6), QColor(PINK))
        back = QPainterPath(QPointF(0, -47))  # long hair falling behind the shoulders
        back.cubicTo(-40, -48, -36, -8, -37, 18)
        back.cubicTo(-38, 44, -49, 56, -42, 90)
        back.lineTo(42, 90)
        back.cubicTo(49, 56, 38, 44, 37, 18)
        back.cubicTo(36, -8, 40, -48, 0, -47)
        p.fillPath(back, HAIR)
        neck = QPainterPath()
        neck.addRect(QRectF(-7, 20, 14, 26))
        p.fillPath(neck, SKIN2)
        body = QPainterPath(QPointF(-41, 92))  # high-collared coat
        body.cubicTo(-41, 58, -30, 50, -9, 45)
        body.lineTo(9, 45)
        body.cubicTo(30, 50, 41, 58, 41, 92)
        p.fillPath(body, HOODIE)
        for s in (-1, 1):
            collar = QPainterPath(QPointF(s * 5, 50))
            collar.lineTo(s * 9, 33)
            collar.quadTo(s * 18, 38, s * 21, 51)
            collar.lineTo(s * 2, 62)
            p.fillPath(collar, QColor("#5a2596"))
        p.setPen(QPen(color(PRIMARY, .7), 1.2))
        p.drawLine(QPointF(0, 62), QPointF(0, 92))
        p.setPen(Qt.NoPen)
        p.fillPath(heart(0, 61, 4.5), QColor(PINK))
        for s in (-1, 1):  # pointed ears
            ear = QPainterPath(QPointF(s * 23, -4))
            ear.quadTo(s * 38, -14, s * 47, -16)
            ear.quadTo(s * 40, 3, s * 22, 9)
            p.fillPath(ear, SKIN2)
        face = QPainterPath(QPointF(0, 35))  # longer face with a defined chin
        face.cubicTo(-8, 34, -25, 20, -26, -4)
        face.cubicTo(-26, -34, 26, -34, 26, -4)
        face.cubicTo(25, 20, 8, 34, 0, 35)
        p.fillPath(face, SKIN)
        p.setBrush(color(PINK, .28))
        for s in (-1, 1):
            p.drawEllipse(QPointF(s * 16, 13), 5, 2.4)
        for s in (-1, 1):  # side-swept hair framing the face
            lock = QPainterPath(QPointF(s * -6, -47))
            lock.cubicTo(s * 24, -52, s * 37, -30, s * 33, 2)
            lock.cubicTo(s * 32, 20, s * 37, 34, s * 30, 52)
            lock.cubicTo(s * 25, 34, s * 27, 14, s * 24, -4)
            lock.cubicTo(s * 21, -18, s * 8, -24, s * -6, -30)
            p.fillPath(lock, linear(0, -50, 0, 40, HAIR2, HAIR))
        streak = QPainterPath(QPointF(4, -48))
        streak.cubicTo(24, -42, 29, -24, 28, 0)
        streak.cubicTo(24, -20, 14, -30, -2, -36)
        p.fillPath(streak, QColor(PINK))
        for s in (-1, 1):  # tall curved horns
            horn = QPainterPath(QPointF(s * 10, -43))
            horn.cubicTo(s * 12, -62, s * 34, -62, s * 27, -86)
            horn.cubicTo(s * 46, -66, s * 40, -46, s * 25, -36)
            p.fillPath(horn, linear(0, -84, 0, -38, PINK, "#7a33d0"))
        self._face(p, busy)
        p.restore()

    def _face(self, p, busy):
        look = math.sin(self.t / 12) * 1.4 if busy else 0
        line = QPen(INK, 2, Qt.SolidLine, Qt.RoundCap)
        for s in (-1, 1):
            c = QPointF(s * 11.5, 3)
            p.setBrush(Qt.NoBrush)
            p.setPen(QPen(HAIR, 1.5, Qt.SolidLine, Qt.RoundCap))  # brow
            brow = QPainterPath(QPointF(s * 6, -8.5))
            brow.quadTo(s * 13, -13 if s > 0 else -11, s * 19, -8)
            p.drawPath(brow)
            if self.mood == "happy" or self.blink:
                p.setPen(line)
                p.drawArc(QRectF(c.x() - 5.5, c.y() - 2, 11, 7), 20 * 16, 140 * 16)
                continue
            eye = QPainterPath(QPointF(s * 5.5, 4.5))  # almond shape
            eye.quadTo(s * 11, -4.5, s * 18.5, 0)
            eye.quadTo(s * 14, 8.5, s * 5.5, 4.5)
            p.fillPath(eye, QColor("#fff6ff"))
            p.save()
            p.setClipPath(eye)
            p.setPen(Qt.NoPen)
            p.setBrush(QBrush(linear(0, -3, 0, 8, "#6a24b8", PINK)))
            p.drawEllipse(c + QPointF(look, -.4), 4, 4.8)
            p.setBrush(INK)
            p.drawEllipse(c + QPointF(look, -.4), 1.4, 3.2)
            p.setBrush(Qt.white)
            p.drawEllipse(c + QPointF(look + 1.4, -2), 1.1, 1.2)
            p.restore()
            lid = QPainterPath(QPointF(s * 5.5, 4.5))
            lid.quadTo(s * 11, -5, s * 18.5, 0)
            lid.lineTo(s * 21.5, -3.5)
            p.setPen(line)
            p.drawPath(lid)
        p.setPen(QPen(SKIN2.darker(125), 1.2, Qt.SolidLine, Qt.RoundCap))
        p.drawLine(QPointF(0, 11), QPointF(1.4, 14))
        p.setPen(QPen(QColor("#a82568"), 2, Qt.SolidLine, Qt.RoundCap))
        smile = QPainterPath(QPointF(-6, 22))
        if self.mood == "error":
            smile.quadTo(0, 19, 6, 22.5)
        else:  # a one-sided smirk with a tiny fang
            smile.quadTo(1, 25.5, 7.5, 20)
        p.drawPath(smile)
        if self.mood != "error":
            p.setPen(Qt.NoPen)
            fang = QPainterPath(QPointF(2.6, 23.4))
            fang.lineTo(4, 26.4)
            fang.lineTo(5.4, 22.2)
            p.fillPath(fang, Qt.white)


def icon():
    pm = QPixmap(128, 128)
    pm.fill(Qt.transparent)
    p = QPainter(pm)
    p.setRenderHint(QPainter.Antialiasing)
    p.setPen(Qt.NoPen)
    for s in (-1, 1):
        horn = QPainterPath(QPointF(64 + s * 14, 44))
        horn.cubicTo(64 + s * 20, 20, 64 + s * 36, 12, 64 + s * 52, 6)
        horn.cubicTo(64 + s * 58, 28, 64 + s * 54, 44, 64 + s * 40, 56)
        p.fillPath(horn, QColor("#8a3fe0"))
    p.fillPath(heart(64, 74, 44), linear(20, 30, 108, 118, PRIMARY, PINK))
    p.end()
    return pm
