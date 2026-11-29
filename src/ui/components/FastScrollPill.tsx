import React, {
    forwardRef,
    useCallback,
    useEffect,
    useImperativeHandle,
    useMemo,
    useRef,
    useState,
} from 'react';
import {
    Animated,
    LayoutChangeEvent,
    PanResponder,
    Platform,
    StyleSheet,
    Text,
    View,
} from 'react-native';

export type FastScrollMode = 'date' | 'alphabet' | 'none';

export interface FastScrollSection {
    key: string;
    label: string;
    shortLabel: string;
    offset: number;
    rowIndex: number;
}

export interface FastScrollAssistItem {
    key: string;
    label: string;
    shortLabel: string;
    targetOffset: number;
    hasItems: boolean;
}

export interface FastScrollPillHandle {
    syncScrollOffset: (offsetY: number) => void;
}

interface FastScrollPillProps {
    mode: FastScrollMode;
    sections: FastScrollSection[];
    assistItems: FastScrollAssistItem[];
    maxScrollOffset: number;
    isLightText: boolean;
    onJumpToOffset: (offset: number) => void;
    onDragStateChange?: (dragging: boolean) => void;
}

const THUMB_HEIGHT = 46;
const RAIL_VERTICAL_PADDING = 10;

// Búsqueda binaria O(log M) para ubicar qué sección (mes o letra) corresponde a un desplazamiento Y exacto
function findSectionAtOffset(
    sections: FastScrollSection[],
    offsetY: number
): FastScrollSection | null {
    if (sections.length === 0) return null;
    let lo = 0;
    let hi = sections.length - 1;
    let best = 0;
    const probe = offsetY + 24;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (sections[mid].offset <= probe) {
            best = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return sections[best];
}

// Píldora arrastrable de indexación rápida tipo libro en el borde derecho del scroll
export const FastScrollPill = React.memo(
    forwardRef<FastScrollPillHandle, FastScrollPillProps>(
        (
            {
                mode,
                sections,
                assistItems,
                maxScrollOffset,
                isLightText,
                onJumpToOffset,
                onDragStateChange,
            },
            ref
        ) => {
            const railRef = useRef<React.ComponentRef<typeof View>>(null);
            const railHeightRef = useRef<number>(0);
            const railPageYRef = useRef<number>(0);
            const [railHeight, setRailHeight] = useState<number>(0);

            const [dragging, setDragging] = useState<boolean>(false);
            const [activeLabel, setActiveLabel] = useState<string>('');
            const [activeAssistKey, setActiveAssistKey] = useState<string | null>(null);

            const draggingRef = useRef<boolean>(false);
            const activeLabelRef = useRef<string>('');
            const activeAssistKeyRef = useRef<string | null>(null);
            const pendingJumpOffsetRef = useRef<number | null>(null);
            const rafJumpRef = useRef<number | null>(null);
            const hideCalloutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

            // Posición vertical animada de la píldora (sin re-renders durante el scroll normal de la lista)
            const thumbTopAnim = useRef(new Animated.Value(0)).current;
            const calloutOpacityAnim = useRef(new Animated.Value(0)).current;

            // Referencias siempre actualizadas para que PanResponder no se recree en cada render
            const modeRef = useRef(mode);
            modeRef.current = mode;
            const sectionsRef = useRef(sections);
            sectionsRef.current = sections;
            const assistItemsRef = useRef(assistItems);
            assistItemsRef.current = assistItems;
            const maxScrollRef = useRef(maxScrollOffset);
            maxScrollRef.current = maxScrollOffset;
            const onJumpRef = useRef(onJumpToOffset);
            onJumpRef.current = onJumpToOffset;
            const onDragChangeRef = useRef(onDragStateChange);
            onDragChangeRef.current = onDragStateChange;

            useEffect(() => {
                return () => {
                    if (rafJumpRef.current !== null) {
                        cancelAnimationFrame(rafJumpRef.current);
                    }
                    if (hideCalloutTimerRef.current) {
                        clearTimeout(hideCalloutTimerRef.current);
                    }
                };
            }, []);

            const measureRailWindow = useCallback(() => {
                railRef.current?.measureInWindow((_x, y, _w, h) => {
                    if (typeof y === 'number' && !Number.isNaN(y)) {
                        railPageYRef.current = y;
                    }
                    if (typeof h === 'number' && h > 0) {
                        railHeightRef.current = h;
                    }
                });
            }, []);

            const handleRailLayout = useCallback(
                (e: LayoutChangeEvent) => {
                    const h = e.nativeEvent.layout.height;
                    if (h > 0 && h !== railHeightRef.current) {
                        railHeightRef.current = h;
                        setRailHeight(h);
                    }
                    measureRailWindow();
                },
                [measureRailWindow]
            );

            // Sincronización imperativa 60fps desde FlatList.onScroll sin provocar re-renders de React
            useImperativeHandle(
                ref,
                () => ({
                    syncScrollOffset: (offsetY: number) => {
                        if (draggingRef.current) return;
                        const h = railHeightRef.current;
                        const usableTrack = Math.max(0, h - THUMB_HEIGHT);
                        const maxScroll = maxScrollRef.current;
                        const ratio =
                            maxScroll > 0
                                ? Math.max(0, Math.min(1, offsetY / maxScroll))
                                : 0;
                        thumbTopAnim.setValue(ratio * usableTrack);
                    },
                }),
                [thumbTopAnim]
            );

            const scheduleJump = useCallback((offset: number) => {
                const clamped = Math.max(0, Math.min(maxScrollRef.current, offset));
                pendingJumpOffsetRef.current = clamped;
                if (rafJumpRef.current === null) {
                    rafJumpRef.current = requestAnimationFrame(() => {
                        rafJumpRef.current = null;
                        const target = pendingJumpOffsetRef.current;
                        if (target !== null) {
                            onJumpRef.current(target);
                        }
                    });
                }
            }, []);

            const applyTouchLocalY = useCallback(
                (localY: number) => {
                    const h = railHeightRef.current;
                    if (h <= 0) return;

                    const clampedY = Math.max(0, Math.min(h, localY));
                    const ratio = h > 1 ? clampedY / h : 0;
                    const usableTrack = Math.max(0, h - THUMB_HEIGHT);
                    thumbTopAnim.setValue(ratio * usableTrack);

                    const currentMode = modeRef.current;
                    const currentAssist = assistItemsRef.current;
                    const currentSections = sectionsRef.current;
                    const maxScroll = maxScrollRef.current;

                    if (currentMode === 'alphabet' && currentAssist.length > 0) {
                        const idx = Math.min(
                            currentAssist.length - 1,
                            Math.max(0, Math.floor(ratio * currentAssist.length))
                        );
                        const chosen = currentAssist[idx];
                        if (chosen) {
                            if (activeLabelRef.current !== chosen.label) {
                                activeLabelRef.current = chosen.label;
                                setActiveLabel(chosen.label);
                            }
                            if (activeAssistKeyRef.current !== chosen.key) {
                                activeAssistKeyRef.current = chosen.key;
                                setActiveAssistKey(chosen.key);
                            }
                            scheduleJump(chosen.targetOffset);
                        }
                        return;
                    }

                    if (currentMode === 'date') {
                        const targetOffset =
                            maxScroll > 0 ? ratio * maxScroll : 0;
                        const matchedSection = findSectionAtOffset(
                            currentSections,
                            targetOffset
                        );
                        const nextLabel =
                            matchedSection?.label ??
                            currentAssist[0]?.label ??
                            '';
                        if (nextLabel && activeLabelRef.current !== nextLabel) {
                            activeLabelRef.current = nextLabel;
                            setActiveLabel(nextLabel);
                        }
                        if (
                            matchedSection &&
                            activeAssistKeyRef.current !== matchedSection.key
                        ) {
                            activeAssistKeyRef.current = matchedSection.key;
                            setActiveAssistKey(matchedSection.key);
                        }
                        scheduleJump(targetOffset);
                    }
                },
                [scheduleJump, thumbTopAnim]
            );

            const endDrag = useCallback(() => {
                draggingRef.current = false;
                setDragging(false);
                onDragChangeRef.current?.(false);
                if (hideCalloutTimerRef.current) {
                    clearTimeout(hideCalloutTimerRef.current);
                }
                hideCalloutTimerRef.current = setTimeout(() => {
                    Animated.timing(calloutOpacityAnim, {
                        toValue: 0,
                        duration: 160,
                        useNativeDriver: true,
                    }).start(() => {
                        if (!draggingRef.current) {
                            activeAssistKeyRef.current = null;
                            setActiveAssistKey(null);
                        }
                    });
                }, 130);
            }, [calloutOpacityAnim]);

            const panResponder = useMemo(
                () =>
                    PanResponder.create({
                        onStartShouldSetPanResponder: () => true,
                        onStartShouldSetPanResponderCapture: () => true,
                        onMoveShouldSetPanResponder: () => true,
                        onMoveShouldSetPanResponderCapture: () => true,
                        onPanResponderTerminationRequest: () => false,
                        onShouldBlockNativeResponder: () => true,
                        onPanResponderGrant: (evt) => {
                            if (hideCalloutTimerRef.current) {
                                clearTimeout(hideCalloutTimerRef.current);
                            }
                            draggingRef.current = true;
                            setDragging(true);
                            onDragChangeRef.current?.(true);

                            Animated.timing(calloutOpacityAnim, {
                                toValue: 1,
                                duration: 90,
                                useNativeDriver: true,
                            }).start();

                            const pageY = evt.nativeEvent.pageY;
                            const fallbackLocalY = evt.nativeEvent.locationY;
                            railRef.current?.measureInWindow((_x, y, _w, h) => {
                                if (typeof h === 'number' && h > 0) {
                                    railHeightRef.current = h;
                                }
                                if (typeof y === 'number' && !Number.isNaN(y) && Platform.OS !== 'web') {
                                    railPageYRef.current = y;
                                    applyTouchLocalY(pageY - y);
                                } else if (typeof pageY === 'number' && railPageYRef.current > 0) {
                                    applyTouchLocalY(pageY - railPageYRef.current);
                                } else {
                                    applyTouchLocalY(fallbackLocalY);
                                }
                            });
                        },
                        onPanResponderMove: (evt, gestureState) => {
                            const moveY =
                                gestureState.moveY > 0
                                    ? gestureState.moveY
                                    : evt.nativeEvent.pageY;
                            if (railPageYRef.current > 0 || moveY > 0) {
                                applyTouchLocalY(moveY - railPageYRef.current);
                            } else {
                                applyTouchLocalY(evt.nativeEvent.locationY);
                            }
                        },
                        onPanResponderRelease: () => endDrag(),
                        onPanResponderTerminate: () => endDrag(),
                    }),
                [applyTouchLocalY, calloutOpacityAnim, endDrag]
            );

            // Para cualquier otro criterio de ordenamiento (más reproducida, duración), retirar completamente la píldora
            if (mode === 'none' || sections.length === 0) {
                return null;
            }

            // Paleta neutra de alto contraste acorde al tema claro u oscuro de Snow Beats
            const pillFill = isLightText
                ? dragging
                    ? '#FFFFFF'
                    : 'rgba(255, 255, 255, 0.88)'
                : dragging
                    ? '#111111'
                    : 'rgba(17, 17, 17, 0.86)';
            const pillBorder = isLightText
                ? 'rgba(0, 0, 0, 0.25)'
                : 'rgba(255, 255, 255, 0.25)';
            const pillGripColor = isLightText ? '#111111' : '#FFFFFF';
            const railTrackBg = isLightText
                ? dragging
                    ? 'rgba(0, 0, 0, 0.52)'
                    : 'rgba(0, 0, 0, 0.28)'
                : dragging
                    ? 'rgba(255, 255, 255, 0.85)'
                    : 'rgba(255, 255, 255, 0.62)';
            const railTrackBorder = isLightText
                ? 'rgba(255, 255, 255, 0.14)'
                : 'rgba(0, 0, 0, 0.14)';
            const assistActiveColor = isLightText ? '#FFFFFF' : '#000000';
            const assistNormalColor = isLightText
                ? 'rgba(255, 255, 255, 0.72)'
                : 'rgba(17, 17, 17, 0.72)';
            const assistEmptyColor = isLightText
                ? 'rgba(255, 255, 255, 0.28)'
                : 'rgba(17, 17, 17, 0.26)';
            const calloutBg = isLightText ? '#FFFFFF' : '#111111';
            const calloutText = isLightText ? '#000000' : '#FFFFFF';
            const calloutBorder = isLightText
                ? 'rgba(0, 0, 0, 0.14)'
                : 'rgba(255, 255, 255, 0.18)';

            const maxCalloutY = Math.max(0, railHeight - 44);
            const calloutTranslateY = thumbTopAnim.interpolate({
                inputRange: [0, Math.max(1, railHeight - THUMB_HEIGHT)],
                outputRange: [0, maxCalloutY],
                extrapolate: 'clamp',
            });

            return (
                <View style={styles.overlay} pointerEvents="box-none">
                    {/* Burbuja flotante de índice tipo pestaña de libro que sigue la píldora */}
                    <Animated.View
                        pointerEvents="none"
                        style={[
                            styles.calloutContainer,
                            mode === 'date' ? styles.calloutDate : styles.calloutAlpha,
                            {
                                backgroundColor: calloutBg,
                                borderColor: calloutBorder,
                                opacity: calloutOpacityAnim,
                                transform: [{ translateY: calloutTranslateY }],
                            },
                        ]}
                    >
                        <Text
                            style={[
                                styles.calloutText,
                                mode === 'date' ? styles.calloutTextDate : styles.calloutTextAlpha,
                                { color: calloutText },
                            ]}
                            numberOfLines={1}
                        >
                            {activeLabel}
                        </Text>
                    </Animated.View>

                    {/* Carril táctil derecho con asistencias (alfabeto del idioma o meses) + píldora arrastrable */}
                    <View
                        ref={railRef}
                        onLayout={handleRailLayout}
                        style={styles.touchRail}
                        {...panResponder.panHandlers}
                    >
                        {/* Asistencias visuales discretas (letras del idioma o abreviaturas de meses) */}
                        <View
                            pointerEvents="none"
                            style={[
                                styles.assistRail,
                                {
                                    backgroundColor: railTrackBg,
                                    borderColor: railTrackBorder,
                                },
                            ]}
                        >
                            {assistItems.map((item) => {
                                const isActive = activeAssistKey === item.key && dragging;
                                return (
                                    <View key={item.key} style={styles.assistSlot}>
                                        <Text
                                            style={[
                                                mode === 'date'
                                                    ? styles.assistMonthText
                                                    : styles.assistLetterText,
                                                {
                                                    color: isActive
                                                        ? assistActiveColor
                                                        : item.hasItems
                                                            ? assistNormalColor
                                                            : assistEmptyColor,
                                                    fontWeight: isActive ? '800' : '600',
                                                },
                                            ]}
                                            numberOfLines={1}
                                        >
                                            {item.shortLabel}
                                        </Text>
                                    </View>
                                );
                            })}
                        </View>

                        {/* Píldora táctil arrastrable en el borde derecho */}
                        <Animated.View
                            pointerEvents="none"
                            style={[
                                styles.pillHandle,
                                {
                                    width: dragging ? 16 : 12,
                                    backgroundColor: pillFill,
                                    borderColor: pillBorder,
                                    transform: [{ translateY: thumbTopAnim }],
                                },
                            ]}
                        >
                            <View style={[styles.gripBar, { backgroundColor: pillGripColor }]} />
                            <View style={[styles.gripBar, { backgroundColor: pillGripColor }]} />
                            <View style={[styles.gripBar, { backgroundColor: pillGripColor }]} />
                        </Animated.View>
                    </View>
                </View>
            );
        }
    )
);

const styles = StyleSheet.create({
    overlay: {
        position: 'absolute',
        top: RAIL_VERTICAL_PADDING,
        bottom: RAIL_VERTICAL_PADDING,
        right: 0,
        left: 0,
        zIndex: 25,
    },
    touchRail: {
        position: 'absolute',
        top: 0,
        bottom: 0,
        right: 0,
        width: 38,
        alignItems: 'flex-end',
        justifyContent: 'center',
    },
    assistRail: {
        position: 'absolute',
        top: 0,
        bottom: 0,
        right: 13,
        width: 22,
        borderRadius: 11,
        borderWidth: StyleSheet.hairlineWidth,
        paddingVertical: 4,
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    assistSlot: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
    },
    assistLetterText: {
        fontSize: 9.5,
        lineHeight: 11,
    },
    assistMonthText: {
        fontSize: 8.5,
        lineHeight: 10,
        letterSpacing: -0.2,
    },
    pillHandle: {
        position: 'absolute',
        top: 0,
        right: 2,
        height: THUMB_HEIGHT,
        borderRadius: 999,
        borderWidth: StyleSheet.hairlineWidth,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 3,
        elevation: 4,
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.28,
        shadowRadius: 4,
    },
    gripBar: {
        width: 5,
        height: 1.5,
        borderRadius: 1,
        opacity: 0.8,
    },
    calloutContainer: {
        position: 'absolute',
        top: 0,
        right: 46,
        borderWidth: 1,
        alignItems: 'center',
        justifyContent: 'center',
        elevation: 8,
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 3 },
        shadowOpacity: 0.35,
        shadowRadius: 8,
    },
    calloutAlpha: {
        minWidth: 46,
        height: 46,
        borderRadius: 23,
        paddingHorizontal: 10,
    },
    calloutDate: {
        minWidth: 118,
        height: 40,
        borderRadius: 20,
        paddingHorizontal: 16,
    },
    calloutText: {
        fontWeight: '800',
    },
    calloutTextAlpha: {
        fontSize: 21,
    },
    calloutTextDate: {
        fontSize: 13.5,
        letterSpacing: 0.2,
    },
});
