//go:build windows

package audio

import (
	"fmt"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	ole32AudioDLL  = windows.NewLazySystemDLL("ole32.dll")
	mfplatAudioDLL = windows.NewLazySystemDLL("mfplat.dll")

	procCoInitializeExAudio   = ole32AudioDLL.NewProc("CoInitializeEx")
	procCoUninitializeAudio   = ole32AudioDLL.NewProc("CoUninitialize")
	procCoCreateInstanceAudio = ole32AudioDLL.NewProc("CoCreateInstance")
	procCoTaskMemFreeAudio    = ole32AudioDLL.NewProc("CoTaskMemFree")

	procMFStartup            = mfplatAudioDLL.NewProc("MFStartup")
	procMFShutdown           = mfplatAudioDLL.NewProc("MFShutdown")
	procMFCreateMediaType    = mfplatAudioDLL.NewProc("MFCreateMediaType")
	procMFCreateSample       = mfplatAudioDLL.NewProc("MFCreateSample")
	procMFCreateMemoryBuffer = mfplatAudioDLL.NewProc("MFCreateMemoryBuffer")
)

const (
	coinitMultithreaded   = 0x0
	clsctxInprocServer    = 0x1
	clsctxAll             = 0x17
	mfVersionWin7Plus     = 0x00020070
	mfStartupLite         = 0x1
	mfETransformNeedMore  = 0xC00D6D72
	mfETransformStreamChg = 0xC00D6D61
	mftMsgBeginStreaming  = 0x10000000
	mftMsgStartOfStream   = 0x10000003
	mftMsgDrain           = 0x00000001
	rpcEChangedMode       = 0x80010106
)

// Media Foundation GUIDs (from Windows SDK mfapi.h / wmcodecdsp.h / mftransform.h)
var (
	clsidAACMFTEncoder = windows.GUID{Data1: 0x93AF0C51, Data2: 0x2275, Data3: 0x45D2, Data4: [8]byte{0xA3, 0x5B, 0xF2, 0xBA, 0x21, 0xCA, 0xED, 0x00}}
	iidIMFTransform    = windows.GUID{Data1: 0xBF94C121, Data2: 0x5B05, Data3: 0x4E6F, Data4: [8]byte{0x80, 0x00, 0xBA, 0x59, 0x89, 0x61, 0x41, 0x4D}}

	mfMediaTypeAudio = windows.GUID{Data1: 0x73647561, Data2: 0x0000, Data3: 0x0010, Data4: [8]byte{0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}}
	mfAudioFormatPCM = windows.GUID{Data1: 0x00000001, Data2: 0x0000, Data3: 0x0010, Data4: [8]byte{0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}}
	mfAudioFormatAAC = windows.GUID{Data1: 0x00001610, Data2: 0x0000, Data3: 0x0010, Data4: [8]byte{0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}}

	mfMTMajorType              = windows.GUID{Data1: 0x48EBA18E, Data2: 0xF8C9, Data3: 0x4687, Data4: [8]byte{0xBF, 0x11, 0x0A, 0x74, 0xC9, 0xF9, 0x6A, 0x8F}}
	mfMTSubtype                = windows.GUID{Data1: 0xF7E34C9A, Data2: 0x42E8, Data3: 0x4714, Data4: [8]byte{0xB7, 0x4B, 0xCB, 0x29, 0xD7, 0x2C, 0x35, 0xE5}}
	mfMTAudioBitsPerSample     = windows.GUID{Data1: 0xF2DEB57F, Data2: 0x40FA, Data3: 0x4764, Data4: [8]byte{0xAA, 0x33, 0xED, 0x4F, 0x2D, 0x1F, 0xF6, 0x69}}
	mfMTAudioSamplesPerSecond  = windows.GUID{Data1: 0x5FAEEAE7, Data2: 0x0290, Data3: 0x4C31, Data4: [8]byte{0x9E, 0x8A, 0xC5, 0x34, 0xF6, 0x8D, 0x9D, 0xBA}}
	mfMTAudioNumChannels       = windows.GUID{Data1: 0x37E48BF5, Data2: 0x645E, Data3: 0x4C5B, Data4: [8]byte{0x89, 0xDE, 0xAD, 0xA9, 0xE2, 0x9B, 0x69, 0x6A}}
	mfMTAudioAvgBytesPerSecond = windows.GUID{Data1: 0x1AAB75C8, Data2: 0xCFEF, Data3: 0x451C, Data4: [8]byte{0xAB, 0x95, 0xAC, 0x03, 0x4B, 0x8E, 0x17, 0x31}}
	mfMTAudioBlockAlignment    = windows.GUID{Data1: 0x322DE230, Data2: 0x9EEB, Data3: 0x43BD, Data4: [8]byte{0xAB, 0x7A, 0xFF, 0x41, 0x22, 0x51, 0x54, 0x1D}}
	mfMTAACPayloadType         = windows.GUID{Data1: 0xBFBABE79, Data2: 0x7434, Data3: 0x4D1C, Data4: [8]byte{0x94, 0xF0, 0x72, 0xA3, 0xB9, 0xE1, 0x71, 0x88}}
	mfMTAACProfileLevel        = windows.GUID{Data1: 0x7632F0E6, Data2: 0x9538, Data3: 0x4D61, Data4: [8]byte{0xAC, 0xDA, 0xEA, 0x29, 0xC8, 0xC1, 0x44, 0x56}}
)

type comObject struct {
	vtable *uintptr
}

func comVtableFn(obj uintptr, index uintptr) uintptr {
	vtbl := *(*uintptr)(unsafe.Pointer(obj))
	return *(*uintptr)(unsafe.Pointer(vtbl + index*unsafe.Sizeof(uintptr(0))))
}

func comRelease(obj uintptr) {
	if obj == 0 {
		return
	}
	_, _, _ = syscall.SyscallN(comVtableFn(obj, 2), obj)
}

func comFailed(hr uintptr) bool {
	return int32(hr) < 0
}

type mftOutputDataBuffer struct {
	StreamID uint32
	_        uint32
	Sample   uintptr
	Status   uint32
	_        uint32
	Events   uintptr
}

// mfAACEncoder wraps the native Windows Media Foundation AAC-LC encoder MFT (CLSID_AACMFTEncoder).
// Pure Go, CGO_ENABLED=0, built into every Windows 10/11 installation.
// Input: 48kHz stereo signed 16-bit LE PCM (4096 bytes = 1024 samples per call).
// Output: raw AAC-LC frames (no ADTS header, matches AudioSpecificConfig [0x11, 0x90]).
type mfAACEncoder struct {
	mft          uintptr
	outSample    uintptr
	outBuffer    uintptr
	mfStarted    bool
	timestampHNS int64
}

func mfSetGUID(attrObj uintptr, key *windows.GUID, val *windows.GUID) error {
	hr, _, _ := syscall.SyscallN(
		comVtableFn(attrObj, 24), // IMFAttributes::SetGUID
		attrObj,
		uintptr(unsafe.Pointer(key)),
		uintptr(unsafe.Pointer(val)),
	)
	if comFailed(hr) {
		return fmt.Errorf("SetGUID failed: 0x%08x", uint32(hr))
	}
	return nil
}

func mfSetUINT32(attrObj uintptr, key *windows.GUID, val uint32) error {
	hr, _, _ := syscall.SyscallN(
		comVtableFn(attrObj, 21), // IMFAttributes::SetUINT32
		attrObj,
		uintptr(unsafe.Pointer(key)),
		uintptr(val),
	)
	if comFailed(hr) {
		return fmt.Errorf("SetUINT32 failed: 0x%08x", uint32(hr))
	}
	return nil
}

func newMFAACEncoder() (*mfAACEncoder, error) {
	if err := mfplatAudioDLL.Load(); err != nil {
		return nil, fmt.Errorf("mfplat.dll unavailable: %w", err)
	}
	hr, _, _ := procMFStartup.Call(mfVersionWin7Plus, mfStartupLite)
	if comFailed(hr) {
		return nil, fmt.Errorf("MFStartup failed: 0x%08x", uint32(hr))
	}
	enc := &mfAACEncoder{mfStarted: true}
	ok := false
	defer func() {
		if !ok {
			enc.Close()
		}
	}()

	var mft uintptr
	hr, _, _ = procCoCreateInstanceAudio.Call(
		uintptr(unsafe.Pointer(&clsidAACMFTEncoder)),
		0,
		clsctxInprocServer,
		uintptr(unsafe.Pointer(&iidIMFTransform)),
		uintptr(unsafe.Pointer(&mft)),
	)
	if comFailed(hr) || mft == 0 {
		return nil, fmt.Errorf("CoCreateInstance(CLSID_AACMFTEncoder) failed: 0x%08x", uint32(hr))
	}
	enc.mft = mft

	// Configure output type FIRST (recommended by Microsoft AAC Encoder MFT docs).
	var outType uintptr
	hr, _, _ = procMFCreateMediaType.Call(uintptr(unsafe.Pointer(&outType)))
	if comFailed(hr) || outType == 0 {
		return nil, fmt.Errorf("MFCreateMediaType(out) failed: 0x%08x", uint32(hr))
	}
	defer comRelease(outType)

	if err := mfSetGUID(outType, &mfMTMajorType, &mfMediaTypeAudio); err != nil {
		return nil, err
	}
	if err := mfSetGUID(outType, &mfMTSubtype, &mfAudioFormatAAC); err != nil {
		return nil, err
	}
	if err := mfSetUINT32(outType, &mfMTAudioBitsPerSample, 16); err != nil {
		return nil, err
	}
	if err := mfSetUINT32(outType, &mfMTAudioSamplesPerSecond, SampleRate); err != nil {
		return nil, err
	}
	if err := mfSetUINT32(outType, &mfMTAudioNumChannels, Channels); err != nil {
		return nil, err
	}
	// 16000 bytes/sec = 128 kbps (official Win10/11 AAC MFT supported rate)
	if err := mfSetUINT32(outType, &mfMTAudioAvgBytesPerSecond, BitrateBps/8); err != nil {
		return nil, err
	}
	// Payload type 0 = raw AAC-LC frames (no ADTS header)
	if err := mfSetUINT32(outType, &mfMTAACPayloadType, 0); err != nil {
		return nil, err
	}
	if err := mfSetUINT32(outType, &mfMTAACProfileLevel, 0x29); err != nil {
		return nil, err
	}

	hr, _, _ = syscall.SyscallN(comVtableFn(mft, 16), mft, 0, outType, 0) // SetOutputType
	if comFailed(hr) {
		return nil, fmt.Errorf("IMFTransform::SetOutputType(AAC) failed: 0x%08x", uint32(hr))
	}

	// Configure input type: 48kHz stereo signed 16-bit PCM.
	var inType uintptr
	hr, _, _ = procMFCreateMediaType.Call(uintptr(unsafe.Pointer(&inType)))
	if comFailed(hr) || inType == 0 {
		return nil, fmt.Errorf("MFCreateMediaType(in) failed: 0x%08x", uint32(hr))
	}
	defer comRelease(inType)

	if err := mfSetGUID(inType, &mfMTMajorType, &mfMediaTypeAudio); err != nil {
		return nil, err
	}
	if err := mfSetGUID(inType, &mfMTSubtype, &mfAudioFormatPCM); err != nil {
		return nil, err
	}
	if err := mfSetUINT32(inType, &mfMTAudioBitsPerSample, 16); err != nil {
		return nil, err
	}
	if err := mfSetUINT32(inType, &mfMTAudioSamplesPerSecond, SampleRate); err != nil {
		return nil, err
	}
	if err := mfSetUINT32(inType, &mfMTAudioNumChannels, Channels); err != nil {
		return nil, err
	}
	if err := mfSetUINT32(inType, &mfMTAudioBlockAlignment, Channels*2); err != nil {
		return nil, err
	}
	if err := mfSetUINT32(inType, &mfMTAudioAvgBytesPerSecond, SampleRate*Channels*2); err != nil {
		return nil, err
	}

	hr, _, _ = syscall.SyscallN(comVtableFn(mft, 15), mft, 0, inType, 0) // SetInputType
	if comFailed(hr) {
		return nil, fmt.Errorf("IMFTransform::SetInputType(PCM) failed: 0x%08x", uint32(hr))
	}

	// Pre-allocate reusable output sample + 8KB buffer for ProcessOutput
	hr, _, _ = procMFCreateSample.Call(uintptr(unsafe.Pointer(&enc.outSample)))
	if comFailed(hr) || enc.outSample == 0 {
		return nil, fmt.Errorf("MFCreateSample(out) failed: 0x%08x", uint32(hr))
	}
	hr, _, _ = procMFCreateMemoryBuffer.Call(8192, uintptr(unsafe.Pointer(&enc.outBuffer)))
	if comFailed(hr) || enc.outBuffer == 0 {
		return nil, fmt.Errorf("MFCreateMemoryBuffer(out) failed: 0x%08x", uint32(hr))
	}
	hr, _, _ = syscall.SyscallN(comVtableFn(enc.outSample, 42), enc.outSample, enc.outBuffer) // AddBuffer
	if comFailed(hr) {
		return nil, fmt.Errorf("IMFSample::AddBuffer(out) failed: 0x%08x", uint32(hr))
	}

	_, _, _ = syscall.SyscallN(comVtableFn(mft, 23), mft, mftMsgBeginStreaming, 0)
	_, _, _ = syscall.SyscallN(comVtableFn(mft, 23), mft, mftMsgStartOfStream, 0)

	ok = true
	return enc, nil
}

// Encode feeds a 48kHz stereo s16le PCM chunk (4096B = 1024 samples) and returns 0 or more raw AAC-LC frames.
func (e *mfAACEncoder) Encode(pcm16 []byte) ([][]byte, error) {
	if e == nil || e.mft == 0 || len(pcm16) == 0 {
		return nil, nil
	}

	var inSample, inBuf uintptr
	hr, _, _ := procMFCreateSample.Call(uintptr(unsafe.Pointer(&inSample)))
	if comFailed(hr) || inSample == 0 {
		return nil, fmt.Errorf("MFCreateSample(in) failed: 0x%08x", uint32(hr))
	}
	defer comRelease(inSample)

	hr, _, _ = procMFCreateMemoryBuffer.Call(uintptr(len(pcm16)), uintptr(unsafe.Pointer(&inBuf)))
	if comFailed(hr) || inBuf == 0 {
		return nil, fmt.Errorf("MFCreateMemoryBuffer(in) failed: 0x%08x", uint32(hr))
	}
	defer comRelease(inBuf)

	var dstPtr uintptr
	hr, _, _ = syscall.SyscallN(comVtableFn(inBuf, 3), inBuf, uintptr(unsafe.Pointer(&dstPtr)), 0, 0) // Lock
	if comFailed(hr) || dstPtr == 0 {
		return nil, fmt.Errorf("IMFMediaBuffer::Lock(in) failed: 0x%08x", uint32(hr))
	}
	dstSlice := unsafe.Slice((*byte)(unsafe.Pointer(dstPtr)), len(pcm16))
	copy(dstSlice, pcm16)
	_, _, _ = syscall.SyscallN(comVtableFn(inBuf, 4), inBuf) // Unlock
	hr, _, _ = syscall.SyscallN(comVtableFn(inBuf, 6), inBuf, uintptr(len(pcm16))) // SetCurrentLength
	if comFailed(hr) {
		return nil, fmt.Errorf("SetCurrentLength(in) failed: 0x%08x", uint32(hr))
	}
	hr, _, _ = syscall.SyscallN(comVtableFn(inSample, 42), inSample, inBuf) // AddBuffer
	if comFailed(hr) {
		return nil, fmt.Errorf("AddBuffer(in) failed: 0x%08x", uint32(hr))
	}

	// Duration in 100-nanosecond units: samples * 10_000_000 / 48000
	numSamples := int64(len(pcm16) / 4)
	durHNS := (numSamples * 10_000_000) / SampleRate
	_, _, _ = syscall.SyscallN(comVtableFn(inSample, 36), inSample, uintptr(e.timestampHNS)) // SetSampleTime
	_, _, _ = syscall.SyscallN(comVtableFn(inSample, 38), inSample, uintptr(durHNS))         // SetSampleDuration
	e.timestampHNS += durHNS

	hr, _, _ = syscall.SyscallN(comVtableFn(e.mft, 24), e.mft, 0, inSample, 0) // ProcessInput
	if comFailed(hr) {
		return nil, fmt.Errorf("ProcessInput failed: 0x%08x", uint32(hr))
	}

	var frames [][]byte
	for {
		// Reset reusable output buffer length to 0 before each ProcessOutput call
		_, _, _ = syscall.SyscallN(comVtableFn(e.outBuffer, 6), e.outBuffer, 0)
		outData := mftOutputDataBuffer{
			StreamID: 0,
			Sample:   e.outSample,
		}
		var status uint32
		hr, _, _ = syscall.SyscallN(
			comVtableFn(e.mft, 25), // ProcessOutput
			e.mft,
			0,
			1,
			uintptr(unsafe.Pointer(&outData)),
			uintptr(unsafe.Pointer(&status)),
		)
		if outData.Events != 0 {
			comRelease(outData.Events)
		}
		if uint32(hr) == mfETransformNeedMore {
			break
		}
		if comFailed(hr) {
			return frames, fmt.Errorf("ProcessOutput failed: 0x%08x", uint32(hr))
		}
		var outPtr uintptr
		var curLen uint32
		hr, _, _ = syscall.SyscallN(
			comVtableFn(e.outBuffer, 3), // Lock
			e.outBuffer,
			uintptr(unsafe.Pointer(&outPtr)),
			0,
			uintptr(unsafe.Pointer(&curLen)),
		)
		if !comFailed(hr) && outPtr != 0 && curLen > 0 {
			raw := make([]byte, curLen)
			copy(raw, unsafe.Slice((*byte)(unsafe.Pointer(outPtr)), curLen))
			frames = append(frames, raw)
		}
		if !comFailed(hr) {
			_, _, _ = syscall.SyscallN(comVtableFn(e.outBuffer, 4), e.outBuffer) // Unlock
		}
	}
	return frames, nil
}

func (e *mfAACEncoder) Close() {
	if e == nil {
		return
	}
	if e.outBuffer != 0 {
		comRelease(e.outBuffer)
		e.outBuffer = 0
	}
	if e.outSample != 0 {
		comRelease(e.outSample)
		e.outSample = 0
	}
	if e.mft != 0 {
		comRelease(e.mft)
		e.mft = 0
	}
	if e.mfStarted {
		_, _, _ = procMFShutdown.Call()
		e.mfStarted = false
	}
}

func probeWindowsMFAAC() bool {
	hr, _, _ := procCoInitializeExAudio.Call(0, coinitMultithreaded)
	needUninit := hr == 0 || hr == 1 // S_OK or S_FALSE
	if needUninit {
		defer procCoUninitializeAudio.Call()
	}
	enc, err := newMFAACEncoder()
	if err != nil {
		return false
	}
	enc.Close()
	return true
}
