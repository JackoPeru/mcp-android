package com.example.androidmcp;

import org.junit.Test;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public final class SessionVeilTest {
    private static final float LEFT = 100;
    private static final float TOP = 900;
    private static final float RIGHT = 300;
    private static final float BOTTOM = 1000;

    @Test public void anyGestureStartOnTheStopPillIsIntercepted() {
        assertTrue(SessionVeil.touchesStopPill(LEFT, TOP, RIGHT, BOTTOM, 200, 950));
        assertTrue(SessionVeil.touchesStopPill(LEFT, TOP, RIGHT, BOTTOM, 0, 0, 200, 950));
        assertTrue(SessionVeil.touchesStopPill(LEFT, TOP, RIGHT, BOTTOM, 0, 0, LEFT, BOTTOM));
    }

    @Test public void tapsOutsideTheStopPillAreNotIntercepted() {
        assertFalse(SessionVeil.touchesStopPill(LEFT, TOP, RIGHT, BOTTOM, 0, 0));
        assertFalse(SessionVeil.touchesStopPill(LEFT, TOP, RIGHT, BOTTOM, LEFT - 1, 950));
        assertFalse(SessionVeil.touchesStopPill(LEFT, TOP, RIGHT, BOTTOM, 200, TOP - 1));
        assertFalse(SessionVeil.touchesStopPill(LEFT, TOP, RIGHT, BOTTOM));
        assertFalse(SessionVeil.touchesStopPill(LEFT, TOP, RIGHT, BOTTOM, 200));
    }
}
