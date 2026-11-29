import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    Animated,
    LayoutChangeEvent,
    PanResponder,
    StyleSheet,
    Text,
    View,
} from 'react-native';

export type FastScrollMode = 'time' | 'alpha' | 'none';

export interface FastScrollAnchor {
    key: string;
    railLabel: string;
    calloutTitle: string;
    calloutSubtitle?: string;
    startOffset: number;
    endOffset: number;
    hasItems: boolean;
    fallbackOffset: number;
}

interface FastScrollPillProps {
    mode: FastScrollMode;
    anchors: FastScrollAnchor[];
    totalContentHeight: number;
    viewportHeight: number;
    scrollProgressAnim: Animated.Value;
    onScrubToOffset: (offset: number) => void;
    onScrubStateChange?: (scrubbing: boolean) => void;
    isLightText: boolean;
    fgColor: string;
    mutedColor: string;
}

const THUMB_HEIGHT = 44;
const THUMB_WIDTH = 22;
const MAX_VISIBLE_TIME_RAIL_LABELS = 14;

function clamp(value: number, min: number, max: number): number {
    if (value < min) return min;
    if (value > max) return max;
    return value;
}

// Convierte un desplazamiento vertical real de FlatList (px) a progreso 0..1 sobre la barra de índice
export function offsetToRailProgress(
    offset: number,
    anchors: FastScrollAnchor[],
    maxScrollOffset: number
): number {
    if (anchors.length === 0) return 0;
    if (maxScrollOffset <= 0 || offset <= 0) return 0;
    if (offset >= maxScrollOffset) return 1;

    // Busca el ancla poblada que contiene este offset
    let matchedIdx = -1;
    for (let i = 0; i < anchors.length; i++) {
        const a = anchors[i];
        if (!a.hasItems) continue;
        if (offset >= a.startOffset && offset < a.endOffset) {
            matchedIdx = i;
            break;
        }
        if (offset >= a.startOffset) {
            matchedIdx = i;
        }
    }

    if (matchedIdx < 0) return 0;
    const anchor = anchors[matchedIdx];
    const span = Math.max(1, anchor.endOffset - anchor.startOffset);
    const within = clamp((offset - anchor.startOffset) / span, 0, 1);
    return clamp((matchedIdx + within) / anchors.length, 0, 1);
}

// Convierte una posición normalizada 0..1 del dedo en el destino exacto (px) y ancla activa
function railProgressToTarget(
    ratio: number,
    anchors: FastScrollAnchor[],
    maxScrollOffset: number
): { targetOffset: number; anchor: FastScrollAnchor; anchorIdx: number } {
    const clampedRatio = clamp(ratio, 0, 1);
    const count = anchors.length;
    const exactSlot = clampedRatio * count;
    const anchorIdx = clamp(Math.floor(exactSlot), 0, count - 1);
    const withinSlot = clamp(exactSlot - anchorIdx, 0, 1);
    const anchor = anchors[anchorIdx];

    let rawOffset: number;
    if (anchor.hasItems) {
        const span = Math.max(0, anchor.endOffset - anchor.startOffset);
        rawOffset = anchor.startOffset + withinSlot * span;
    } else {
        rawOffset = anchor.fallbackOffset;
    }

    const targetOffset = clamp(rawOffset, 0, Math.max(0, maxScrollOffset));
    return { targetOffset, anchor, anchorIdx };
}

export const FastScrollPill: React.FC<FastScrollPillProps> = React.memo(
    ({
        mode,
        anchors,
        totalContentHeight,
        viewportHeight,
        scrollProgressAnim,
        onScrubToOffset,
        onScrubStateChange,
        isLightText,
        fgColor,
        mutedColor,
    }) => {
        const railRef = useRef<React.ComponentRef<typeof View>>(null);
        const [trackHeight, setTrackHeight] = useState<number>(0);
        const [isScrubbing, setIsScrubbing] = useState<boolean>(false);
        const [activeAnchorIdx, setActiveAnchorIdx] = useState<number>(0);

        const railMetricsRef = useRef<{ pageY: number; height: number }>({ pageY: 0, height: 0 });
        const anchorsRef = useRef<FastScrollAnchor[]>(anchors);
        anchorsRef.current = anchors;

        const maxScrollOffset = Math.max(0, totalContentHeight - viewportHeight);
        const maxScrollOffsetRef = useRef<number>(maxScrollOffset);
        maxScrollOffsetRef.current = maxScrollOffset;

        const onScrubToOffsetRef = useRef(onScrubToOffset);
        onScrubToOffsetRef.current = onScrubToOffset;

        const onScrubStateChangeRef = useRef(onScrubStateChange);
        onScrubStateChangeRef.current = onScrubStateChange;

        const calloutOpacity = useRef(new Animated.Value(0)).current;
        const lastAnchorIdxRef = useRef<number>(-1);
        const lastSentOffsetRef = useRef<number>(-1);

        const measureRail = useCallback(() => {
            railRef.current?.measureInWindow((_x: number, y: number, _w: number, h: number) => {
                if (typeof y === 'number' && typeof h === 'number' && h > 0) {
                    railMetricsRef.current = { pageY: y, height: h };
                }
            });
        }, []);

        const handleRailLayout = useCallback(
            (e: LayoutChangeEvent) => {
                const h = e.nativeEvent.layout.height;
                if (h > 0) {
                    setTrackHeight(h);
                    railMetricsRef.current.height = h;
                    requestAnimationFrame(measureRail);
                }
            },
            [measureRail]
        );

        useEffect(() => {
            Animated.timing(calloutOpacity, {
                toValue: isScrubbing ? 1 : 0,
                duration: isScrubbing ? 90 : 170,
                useNativeDriver: true,
            }).start();
        }, [isScrubbing, calloutOpacity]);

        const applyTouchAtLocalY = useCallback(
            (localY: number) => {
                const list = anchorsRef.current;
                if (list.length === 0) return;

                const h = Math.max(THUMB_HEIGHT + 1, railMetricsRef.current.height);
                const usable = Math.max(1, h - THUMB_HEIGHT);
                const ratio = clamp((localY - THUMB_HEIGHT / 2) / usable, 0, 1);

                scrollProgressAnim.setValue(ratio);

                const { targetOffset, anchorIdx } = railProgressToTarget(
                    ratio,
                    list,
                    maxScrollOffsetRef.current
                );

                if (anchorIdx !== lastAnchorIdxRef.current) {
                    lastAnchorIdxRef.current = anchorIdx;
                    setActiveAnchorIdx(anchorIdx);
                }

                if (Math.abs(targetOffset - lastSentOffsetRef.current) >= 1) {
                    lastSentOffsetRef.current = targetOffset;
                    onScrubToOffsetRef.current(targetOffset);
                }
            },
            [scrollProgressAnim]
        );

        const panResponder = useMemo(
            () =>
                PanResponder.create({
                    onStartShouldSetPanResponder: () => true,
                    onStartShouldSetPanResponderCapture: () => true,
                    onMoveShouldSetPanResponder: () => true,
                    onMoveShouldSetPanResponderCapture: () => true,
                    onPanResponderTerminationRequest: () => false,
                    onPanResponderGrant: (evt) => {
                        setIsScrubbing(true);
                        onScrubStateChangeRef.current?.(true);
                        lastSentOffsetRef.current = -1;
                        const { pageY, locationY } = evt.nativeEvent;
                        // Recalcula pageY exacto del riel usando la relación pageY - locationY del toque inicial
                        if (typeof pageY === 'number' && typeof locationY === 'number') {
                            railMetricsRef.current.pageY = pageY - locationY;
                        }
                        applyTouchAtLocalY(locationY);
                    },
                    onPanResponderMove: (evt, gestureState) => {
                        const rawPageY =
                            typeof evt.nativeEvent.pageY === 'number'
                                ? evt.nativeEvent.pageY
                                : gestureState.moveY;
                        const localY = rawPageY - railMetricsRef.current.pageY;
                        applyTouchAtLocalY(localY);
                    },
                    onPanResponderRelease: () => {
                        setIsScrubbing(false);
                        onScrubStateChangeRef.current?.(false);
                    },
                    onPanResponderTerminate: () => {
                        setIsScrubbing(false);
                        onScrubStateChangeRef.current?.(false);
                    },
                }),
            [applyTouchAtLocalY]
        );

        // Etiquetas de asistencia visibles sobre el riel (en tiempo limita a 14 marcas limpias si hay muchos meses)
        const visibleRailItems = useMemo(() => {
            if (anchors.length === 0) return [];
            if (mode === 'alpha' || anchors.length <= MAX_VISIBLE_TIME_RAIL_LABELS) {
                return anchors.map((a, index) => ({ anchor: a, index }));
            }
            const result: { anchor: FastScrollAnchor; index: number }[] = [];
            const step = (anchors.length - 1) / (MAX_VISIBLE_TIME_RAIL_LABELS - 1);
            let prevIndex = -1;
            for (let i = 0; i < MAX_VISIBLE_TIME_RAIL_LABELS; i++) {
                const idx = Math.round(i * step);
                if (idx !== prevIndex && anchors[idx]) {
                    result.push({ anchor: anchors[idx], index: idx });
                    prevIndex = idx;
                }
            }
            return result;
        }, [anchors, mode]);

        if (mode === 'none' || anchors.length === 0) {
            return null;
        }

        const usableTrack = Math.max(1, trackHeight - THUMB_HEIGHT);
        const thumbTranslateY = scrollProgressAnim.interpolate({
            inputRange: [0, 1],
            outputRange: [0, usableTrack],
            extrapolate: 'clamp',
        });

        const activeAnchor = anchors[clamp(activeAnchorIdx, 0, anchors.length - 1)] ?? anchors[0];

        const pillBg = isScrubbing
            ? isLightText
                ? '#FFFFFF'
                : '#111827'
            : isLightText
              ? 'rgba(255, 255, 255, 0.24)'
              : 'rgba(17, 24, 39, 0.22)';
        const pillBorder = isScrubbing
            ? isLightText
                ? '#FFFFFF'
                : '#111827'
            : isLightText
              ? 'rgba(255, 255, 255, 0.42)'
              : 'rgba(17, 24, 39, 0.34)';
        const gripColor = isScrubbing
            ? isLightText
                ? '#000000'
                : '#FFFFFF'
            : isLightText
              ? 'rgba(255, 255, 255, 0.92)'
              : 'rgba(17, 24, 39, 0.85)';

        const calloutBg = isLightText ? '#FFFFFF' : '#111827';
        const calloutText = isLightText ? '#000000' : '#FFFFFF';
        const calloutSubText = isLightText ? 'rgba(0,0,0,0.6)' : 'rgba(255,255,255,0.68)';

        return (
            <View pointerEvents="box-none" style={styles.overlay}>
                {/* Burbuja flotante de índice tipo libro (sigue verticalmente a la píldora al arrastrar) */}
                <Animated.View
                    pointerEvents="none"
                    style={[
                        styles.calloutAnchor,
                        {
                            opacity: calloutOpacity,
                            transform: [{ translateY: thumbTranslateY }],
                        },
                    ]}
                >
                    <View
                        style={[
                            mode === 'alpha' ? styles.calloutAlphaPill : styles.calloutTimePill,
                            {
                                backgroundColor: calloutBg,
                                borderColor: isLightText
                                    ? 'rgba(0,0,0,0.14)'
                                    : 'rgba(255,255,255,0.18)',
                            },
                        ]}
                    >
                        <Text
                            style={[
                                mode === 'alpha' ? styles.calloutAlphaText : styles.calloutTimeText,
                                {
                                    color: calloutText,
                                    opacity: activeAnchor.hasItems ? 1 : 0.45,
                                },
                            ]}
                            numberOfLines={1}
                        >
                            {activeAnchor.calloutTitle}
                        </Text>
                        {mode === 'time' && !!activeAnchor.calloutSubtitle && (
                            <Text
                                style={[styles.calloutSubtitle, { color: calloutSubText }]}
                                numberOfLines={1}
                            >
                                {activeAnchor.calloutSubtitle}
                            </Text>
                        )}
                    </View>
                </Animated.View>

                {/* Riel derecho táctil: asistencia de alfabeto o meses + píldora arrastrable */}
                <View
                    ref={railRef}
                    onLayout={handleRailLayout}
                    style={styles.railHitZone}
                    {...panResponder.panHandlers}
                >
                    {/* Guía vertical de letras (idioma actual) o meses del año */}
                    <View pointerEvents="none" style={styles.assistanceColumn}>
                        {visibleRailItems.map(({ anchor, index }) => {
                            const isCurrent = isScrubbing && activeAnchorIdx === index;
                            return (
                                <Text
                                    key={anchor.key}
                                    style={[
                                        mode === 'time'
                                            ? styles.railMonthLabel
                                            : styles.railAlphaLabel,
                                        {
                                            color: isCurrent ? fgColor : mutedColor,
                                            opacity: isCurrent
                                                ? 1
                                                : anchor.hasItems
                                                  ? isScrubbing
                                                      ? 0.9
                                                      : 0.62
                                                  : 0.28,
                                            fontWeight: isCurrent ? '800' : '600',
                                        },
                                    ]}
                                    numberOfLines={1}
                                >
                                    {anchor.railLabel}
                                </Text>
                            );
                        })}
                    </View>

                    {/* Píldora arrastrable en la barra de scroll */}
                    <Animated.View
                        pointerEvents="none"
                        style={[
                            styles.thumbPill,
                            {
                                backgroundColor: pillBg,
                                borderColor: pillBorder,
                                transform: [
                                    { translateY: thumbTranslateY },
                                    { scaleX: isScrubbing ? 1.08 : 1 },
                                ],
                            },
                        ]}
                    >
                        <View style={[styles.gripBar, { backgroundColor: gripColor }]} />
                        <View style={[styles.gripBar, { backgroundColor: gripColor }]} />
                        <View style={[styles.gripBar, { backgroundColor: gripColor }]} />
                    </Animated.View>
                </View>
            </View>
        );
    }
);

FastScrollPill.displayName = 'FastScrollPill';

const styles = StyleSheet.create({
    overlay: {
        position: 'absolute',
        top: 6,
        bottom: 10,
        right: 0,
        left: 0,
        zIndex: 25,
    },
    railHitZone: {
        position: 'absolute',
        top: 0,
        bottom: 0,
        right: 0,
        width: 44,
        flexDirection: 'row',
        alignItems: 'stretch',
        justifyContent: 'flex-end',
    },
    assistanceColumn: {
        position: 'absolute',
        top: THUMB_HEIGHT / 2 - 6,
        bottom: THUMB_HEIGHT / 2 - 6,
        right: THUMB_WIDTH + 4,
        width: 24,
        justifyContent: 'space-between',
        alignItems: 'center',
    },
    railAlphaLabel: {
        fontSize: 9,
        lineHeight: 11,
        textAlign: 'center',
    },
    railMonthLabel: {
        fontSize: 8.5,
        lineHeight: 11,
        textAlign: 'right',
    },
    thumbPill: {
        position: 'absolute',
        top: 0,
        right: 3,
        width: THUMB_WIDTH,
        height: THUMB_HEIGHT,
        borderRadius: THUMB_WIDTH / 2,
        borderWidth: 1,
        justifyContent: 'center',
        alignItems: 'center',
        gap: 3.5,
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.25,
        shadowRadius: 4,
        elevation: 4,
    },
    gripBar: {
        width: 10,
        height: 1.8,
        borderRadius: 1,
    },
    calloutAnchor: {
        position: 'absolute',
        top: 0,
        right: 54,
        height: THUMB_HEIGHT,
        justifyContent: 'center',
        alignItems: 'flex-end',
    },
    calloutAlphaPill: {
        minWidth: 52,
        height: 52,
        borderRadius: 26,
        borderWidth: 1,
        paddingHorizontal: 14,
        justifyContent: 'center',
        alignItems: 'center',
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 3 },
        shadowOpacity: 0.3,
        shadowRadius: 8,
        elevation: 6,
    },
    calloutAlphaText: {
        fontSize: 24,
        fontWeight: '800',
    },
    calloutTimePill: {
        minWidth: 130,
        paddingHorizontal: 16,
        paddingVertical: 8,
        borderRadius: 24,
        borderWidth: 1,
        justifyContent: 'center',
        alignItems: 'center',
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 3 },
        shadowOpacity: 0.3,
        shadowRadius: 8,
        elevation: 6,
    },
    calloutTimeText: {
        fontSize: 14.5,
        fontWeight: '800',
    },
    calloutSubtitle: {
        fontSize: 11,
        fontWeight: '600',
        marginTop: 1,
    },
});
