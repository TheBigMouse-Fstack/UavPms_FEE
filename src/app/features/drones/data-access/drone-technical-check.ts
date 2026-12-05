import { DestroyRef, signal, Signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, Validators } from '@angular/forms';
import { UavInspectionConclusion, UavInspectionSourceType, UavRecord } from '../../../models/drone-management.models';

export const BIST_NUMERIC_FIELDS = [
  { field: 'batteryPercent', code: 'BATTERY_PERCENT', label: 'Dung lượng pin (%)', subsystem: 'Power', unit: '%', minimum: 50 },
  { field: 'batteryVoltage', code: 'BATTERY_VOLTAGE', label: 'Điện áp pin (V)', subsystem: 'Power', unit: 'V', minimum: 21 },
  { field: 'gpsSatelliteCount', code: 'GPS_SATELLITES', label: 'Số vệ tinh GNSS', subsystem: 'Navigation', unit: 'sats', minimum: 10 },
  { field: 'rfSignalQuality', code: 'RF_SIGNAL_QUALITY', label: 'Tín hiệu vô tuyến (%)', subsystem: 'Communication', unit: '%', minimum: 70 },
] as const;

export const BIST_CHECK_FIELDS = [
  { field: 'framePassed', code: 'FRAME_INTEGRITY', label: 'Khung thân', subsystem: 'Airframe' },
  { field: 'propellersPassed', code: 'PROPELLERS_OK', label: 'Cánh quạt', subsystem: 'Propulsion' },
  { field: 'motorsPassed', code: 'MOTORS_OK', label: 'Động cơ', subsystem: 'Propulsion' },
  { field: 'cameraPassed', code: 'CAMERA_PAYLOAD_OK', label: 'Camera / Gimbal', subsystem: 'Payload' },
] as const;

export const flightControllerForm = (fb: FormBuilder) => fb.nonNullable.group({
  flightControllerUid: ['', Validators.required],
  boardIdentifier: [''],
  firmwareName: [''],
  firmwareVersion: [''],
});

export const inspectionForm = (fb: FormBuilder) => fb.nonNullable.group({
  sourceType: ['manual' as UavInspectionSourceType | '', Validators.required],
  conclusion: ['Passed' as UavInspectionConclusion | '', Validators.required],
  batteryPercent: fb.control<number | null>(null, [Validators.min(0), Validators.max(100)]),
  batteryVoltage: fb.control<number | null>(null, Validators.min(0)),
  gpsSatelliteCount: fb.control<number | null>(null, Validators.min(0)),
  rfSignalQuality: fb.control<number | null>(null, [Validators.min(0), Validators.max(100)]),
  framePassed: fb.control<boolean | null>(null),
  propellersPassed: fb.control<boolean | null>(null),
  motorsPassed: fb.control<boolean | null>(null),
  cameraPassed: fb.control<boolean | null>(null),
  notes: [''],
});

export function flightControllerPayload(form: ReturnType<typeof flightControllerForm>) {
  const raw = form.getRawValue();
  return {
    flightControllerUid: raw.flightControllerUid.trim(),
    boardIdentifier: raw.boardIdentifier.trim() || undefined,
    firmwareName: raw.firmwareName.trim() || undefined,
    firmwareVersion: raw.firmwareVersion.trim() || undefined,
  };
}

export function isSameActiveController(
  active: UavRecord['activeFlightController'],
  controller: ReturnType<typeof flightControllerPayload>,
): boolean {
  return !!active?.isActive && active.flightControllerUid === controller.flightControllerUid &&
    (active.boardIdentifier || undefined) === controller.boardIdentifier &&
    (active.firmwareName || undefined) === controller.firmwareName &&
    (active.firmwareVersion || undefined) === controller.firmwareVersion;
}

type BistFormValues = ReturnType<ReturnType<typeof inspectionForm>['getRawValue']>;

/** Tên tiếng Việt các hạng mục ĐÃ NHẬP nhưng không đạt (dưới ngưỡng hoặc chọn "Không đạt"). Mục bỏ trống không tính. */
export function failedBistMetrics(raw: BistFormValues): string[] {
  const failed: string[] = [];
  for (const { field, label, minimum } of BIST_NUMERIC_FIELDS) {
    const value = raw[field];
    if (value !== null && value < minimum) failed.push(label);
  }
  for (const { field, label } of BIST_CHECK_FIELDS) {
    if (raw[field] === false) failed.push(label);
  }
  return failed;
}

/**
 * Theo dõi form BIST: khi có hạng mục không đạt thì tự đặt kết luận là `Failed` (UI khóa lựa chọn `Passed`).
 * Khi mọi mục đã nhập đều đạt, kỹ thuật viên được chọn lại kết luận; vẫn có thể chủ động chọn `Failed`.
 * Trả về danh sách tên hạng mục không đạt để hiện chú thích dưới ô Kết luận.
 */
export function watchBistFailures(form: ReturnType<typeof inspectionForm>, destroyRef: DestroyRef): Signal<string[]> {
  const failures = signal(failedBistMetrics(form.getRawValue()));
  form.valueChanges.pipe(takeUntilDestroyed(destroyRef)).subscribe(() => {
    const failed = failedBistMetrics(form.getRawValue());
    failures.set(failed);
    if (failed.length > 0 && form.controls.conclusion.value !== 'Failed') {
      form.controls.conclusion.setValue('Failed', { emitEvent: false });
    }
  });
  return failures.asReadonly();
}

export function inspectionPayload(form: ReturnType<typeof inspectionForm>) {
  const raw = form.getRawValue();
  if (form.invalid || !raw.sourceType || !raw.conclusion) return null;
  // BRL-12: có mục không đạt thì biên bản bắt buộc là Failed, không bao giờ gửi Passed.
  const conclusion = failedBistMetrics(raw).length > 0 ? 'Failed' : raw.conclusion;

  const readings = BIST_NUMERIC_FIELDS.map(({ field, code, subsystem, unit, minimum }) => {
    const numericValue = raw[field];
    return {
      metricCode: code, subsystem, unit, numericValue, boolValue: null,
      passed: numericValue === null ? null : numericValue >= minimum,
      isRequired: true,
      // BE (DroneTechnicalHealthEvaluationPolicy) hiện coi cả 8 hạng mục BIST là bắt buộc/critical.
      critical: true,
    };
  });
  const checks = BIST_CHECK_FIELDS.map(({ field, code, subsystem }) => ({
    metricCode: code, subsystem, numericValue: null, boolValue: raw[field], passed: raw[field], isRequired: true, critical: true,
  }));
  const allMetrics = [...readings, ...checks];
  const metrics = allMetrics.filter((metric) => metric.numericValue != null || metric.boolValue != null);
  return {
    sourceType: raw.sourceType,
    conclusion,
    notes: raw.notes.trim() || null,
    metrics,
    missingMetricCodes: allMetrics.filter((metric) => metric.numericValue == null && metric.boolValue == null)
      .map((metric) => metric.metricCode),
  };
}

interface InspectionMetricEvidence {
  readonly metricCode: string;
  readonly numericValue: number | null;
  readonly boolValue: boolean | null;
  readonly passed?: boolean | null;
}

type InspectionEvidence = Pick<NonNullable<UavRecord['lastTechnicalInspection']>, 'status' | 'validUntil'> & {
  readonly missingMetricCodes?: readonly string[];
  readonly conclusion?: string | null;
  readonly metrics?: readonly InspectionMetricEvidence[];
};

/** Tên các hạng mục kiểm định không đạt trong biên bản đã lưu. */
function failedInspectionMetricLabels(metrics: readonly InspectionMetricEvidence[] | undefined): string[] {
  const failed: string[] = [];
  for (const metric of metrics ?? []) {
    const numericField = BIST_NUMERIC_FIELDS.find((f) => f.code === metric.metricCode);
    const checkField = BIST_CHECK_FIELDS.find((f) => f.code === metric.metricCode);
    const belowMinimum = Boolean(numericField) && metric.numericValue !== null && metric.numericValue < numericField!.minimum;
    if (metric.passed === false || metric.boolValue === false || belowMinimum) {
      failed.push(numericField?.label ?? checkField?.label ?? metric.metricCode);
    }
  }
  return failed;
}

export function droneTechnicalState(
  controller: UavRecord['activeFlightController'],
  inspection: InspectionEvidence | null | undefined,
) {
  const linked = controller?.isActive === true && Boolean(controller.flightControllerUid);
  const statusPassed = inspection?.status?.trim().toLowerCase() === 'passed';
  const concludedFailed = inspection?.conclusion?.trim().toLowerCase() === 'failed';
  const failedLabels = failedInspectionMetricLabels(inspection?.metrics);
  // Bỏ check hết hạn 7 ngày (ValidUntil): chỉ yêu cầu biên bản kiểm định gần nhất đạt chuẩn (Passed) và đủ thông số.
  const hasPassed = statusPassed && !concludedFailed && !inspection?.missingMetricCodes?.length && failedLabels.length === 0;
  const reasons: string[] = [];
  if (!linked) reasons.push('Chưa ghép FC.');
  if (!inspection) reasons.push('Chưa có biên bản kiểm định.');
  else if (failedLabels.length > 0) reasons.push(`Có hạng mục kiểm định không đạt chuẩn: ${failedLabels.join(', ')}.`);
  else if (!hasPassed) reasons.push('Biên bản kiểm định gần nhất chưa đạt.');

  if (linked && hasPassed) return { ready: true, label: 'Đạt chuẩn', reason: '' };
  if (inspection && !hasPassed) return { ready: false, label: 'Cần bảo trì', reason: reasons.join(' ') };
  if (!inspection) return { ready: false, label: 'Chưa kiểm định', reason: reasons.join(' ') };
  return { ready: false, label: 'Chưa ghép FC', reason: reasons.join(' ') };
}
