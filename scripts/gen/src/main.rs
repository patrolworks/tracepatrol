fn main() {
    let out = std::env::args().nth(1).expect("out dir");
    let proto_root = std::env::args().nth(2).expect("proto root");
    let files = [
        "opentelemetry/proto/common/v1/common.proto",
        "opentelemetry/proto/resource/v1/resource.proto",
        "opentelemetry/proto/logs/v1/logs.proto",
        "opentelemetry/proto/metrics/v1/metrics.proto",
        "opentelemetry/proto/trace/v1/trace.proto",
        "opentelemetry/proto/collector/logs/v1/logs_service.proto",
        "opentelemetry/proto/collector/metrics/v1/metrics_service.proto",
        "opentelemetry/proto/collector/trace/v1/trace_service.proto",
    ];
    let full: Vec<String> = files.iter().map(|f| format!("{proto_root}/{f}")).collect();
    prost_build::Config::new()
        .disable_comments(["."])
        .out_dir(out)
        .compile_protos(&full, &[proto_root])
        .unwrap();
}
