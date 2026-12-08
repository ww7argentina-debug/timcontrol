//go:build windows

package audio

import (
	"context"
	"fmt"
	"log"
	"runtime"
	"syscall"
	"time"
	"unsafe"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
	"golang.org/x/sys/windows"
)

// WASAPI COM GUIDs (from Windows SDK mmdeviceapi.h / audioclient.h / endpointvolume.h)
var (
	clsidMMDeviceEnumerator = windows.GUID{Data1: 0xBCDE0395, Data2: 0xE52F, Data3: 0x467C, Data4: [8]byte{0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E}}
	iidIMMDeviceEnumerator  = windows.GUID{Data1: 0xA95664D2, Data2: 0x9614, Data3: 0x4F35, Data4: [8]byte{0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6}}
	iidIAudioClient         = windows.GUID{Data1: 0x1CB9AD4C, Data2: 0xDBFA, Data3: 0x4C32, Data4: [8]byte{0xB1, 0x78, 0xC2, 0xF5, 0x68, 0xA7, 0x03, 0xB2}}
	iidIAudioCaptureClient  = windows.GUID{Data1: 0xC8ADBD64, Data2: 0xE71E, Data3: 0x48A0, Data4: [8]byte{0xA4, 0xDE, 0x18, 0x5C, 0x39, 0x5C, 0xD3, 0x17}}
	iidIAudioEndpointVolume = windows.GUID{Data1: 0x5CDF2C82, Data2: 0x841E, Data3: 0x4546, Data4: [8]byte{0x97, 0x22, 0x0C, 0xF7, 0x40, 0x78, 0x22, 0x9A}}

	ksDataFormatSubtypeIEEEFloat = windows.GUID{Data1: 0x00000003, Data2: 0x0000, Data3: 0x0010, Data4: [8]byte{0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}}
	ksDataFormatSubtypePCM       = windows.GUID{Data1: 0x00000001, Data2: 0x0000, Data3: 0x0010, Data4: [8]byte{0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}}
)

const (
	wasapiFlowRender             = 0 // eRender
	wasapiRoleConsole            = 0 // eConsole
	wasapiShareModeShared        = 0
	wasapiStreamFlagsLoopback    = 0x00020000
	wasapiBufferFlagSilent       = 0x2
	wasapiErrDeviceInvalidated   = 0x88890004
	endpointHardwareSupportMute  = 0x00000002
	waveFormatPCM                = 1
	waveFormatIEEEFloat          = 3
	waveFormatExtensible         = 0xFFFE
)

type waveFormatEx struct {
	FormatTag      uint16
	Channels       uint16
	SamplesPerSec  uint32
	AvgBytesPerSec uint32
	BlockAlign     uint16
	BitsPerSample  uint16
	CbSize         uint16
}

type waveFormatExtensibleStruct struct {
	Format              waveFormatEx
	ValidBitsPerSample  uint16
	ChannelMask         uint32
	SubFormat           windows.GUID
}

func openDefaultRenderEndpoint() (enumObj uintptr, devObj uintptr, err error) {
	hr, _, _ := procCoCreateInstanceAudio.Call(
		uintptr(unsafe.Pointer(&clsidMMDeviceEnumerator)),
		0,
		clsctxAll,
		uintptr(unsafe.Pointer(&iidIMMDeviceEnumerator)),
		uintptr(unsafe.Pointer(&enumObj)),
	)
	if comFailed(hr) || enumObj == 0 {
		return 0, 0, fmt.Errorf("CoCreateInstance(MMDeviceEnumerator) failed: 0x%08x", uint32(hr))
	}
	hr, _, _ = syscall.SyscallN(
		comVtableFn(enumObj, 4), // GetDefaultAudioEndpoint
		enumObj,
		wasapiFlowRender,
		wasapiRoleConsole,
		uintptr(unsafe.Pointer(&devObj)),
	)
	if comFailed(hr) || devObj == 0 {
		comRelease(enumObj)
		return 0, 0, fmt.Errorf("GetDefaultAudioEndpoint(eRender) failed: 0x%08x", uint32(hr))
	}
	return enumObj, devObj, nil
}

func probePlatformCapabilities() Capabilities {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	hr, _, _ := procCoInitializeExAudio.Call(0, coinitMultithreaded)
	if hr == 0 || hr == 1 {
		defer procCoUninitializeAudio.Call()
	}

	enumObj, devObj, err := openDefaultRenderEndpoint()
	if err != nil {
		return Capabilities{}
	}
	defer comRelease(devObj)
	defer comRelease(enumObj)

	// Check whether hardware mute is supported (only hardware mute preserves WASAPI Loopback audio)
	muteRemoteOK := false
	var epVol uintptr
	hr, _, _ = syscall.SyscallN(
		comVtableFn(devObj, 3), // IMMDevice::Activate
		devObj,
		uintptr(unsafe.Pointer(&iidIAudioEndpointVolume)),
		clsctxAll,
		0,
		uintptr(unsafe.Pointer(&epVol)),
	)
	if !comFailed(hr) && epVol != 0 {
		var hwMask uint32
		hr2, _, _ := syscall.SyscallN(comVtableFn(epVol, 19), epVol, uintptr(unsafe.Pointer(&hwMask))) // QueryHardwareSupport
		if !comFailed(hr2) && (hwMask&endpointHardwareSupportMute) != 0 {
			muteRemoteOK = true
		}
		comRelease(epVol)
	}

	aacOK := probeWindowsMFAAC()
	backend := "wasapi-adpcm"
	if aacOK {
		backend = "wasapi-aac"
	}
	return Capabilities{
		Available:  true,
		Backend:    backend,
		AACOK:      aacOK,
		MuteRemote: muteRemoteOK,
	}
}

func streamPlatformAudio(ctx context.Context, opts StreamOptions, onFrame FrameCallback) error {
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		err := runWASAPILoopbackOnce(ctx, opts, onFrame)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			log.Printf("[audio:wasapi] stream interrupted (%v), reopening in 300ms...", err)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(300 * time.Millisecond):
		}
	}
}

func runWASAPILoopbackOnce(ctx context.Context, opts StreamOptions, onFrame FrameCallback) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	hr, _, _ := procCoInitializeExAudio.Call(0, coinitMultithreaded)
	if hr == 0 || hr == 1 {
		defer procCoUninitializeAudio.Call()
	}

	enumObj, devObj, err := openDefaultRenderEndpoint()
	if err != nil {
		return err
	}
	defer comRelease(devObj)
	defer comRelease(enumObj)

	// Optional remote speaker mute: ONLY apply when endpoint supports hardware mute so WASAPI loopback keeps receiving full audio.
	var epVol uintptr
	var restoreMute bool
	var prevMuted int32
	if opts.MuteRemoteSpeaker {
		hr, _, _ = syscall.SyscallN(
			comVtableFn(devObj, 3),
			devObj,
			uintptr(unsafe.Pointer(&iidIAudioEndpointVolume)),
			clsctxAll,
			0,
			uintptr(unsafe.Pointer(&epVol)),
		)
		if !comFailed(hr) && epVol != 0 {
			var hwMask uint32
			hrMask, _, _ := syscall.SyscallN(comVtableFn(epVol, 19), epVol, uintptr(unsafe.Pointer(&hwMask)))
			if !comFailed(hrMask) && (hwMask&endpointHardwareSupportMute) != 0 {
				_, _, _ = syscall.SyscallN(comVtableFn(epVol, 15), epVol, uintptr(unsafe.Pointer(&prevMuted))) // GetMute
				if prevMuted == 0 {
					hrMute, _, _ := syscall.SyscallN(comVtableFn(epVol, 14), epVol, 1, 0) // SetMute(TRUE)
					if !comFailed(hrMute) {
						restoreMute = true
					}
				}
			} else {
				log.Printf("[audio:wasapi] skipping speaker mute: endpoint lacks hardware mute support (would silence loopback)")
			}
		}
	}
	defer func() {
		if epVol != 0 {
			if restoreMute {
				_, _, _ = syscall.SyscallN(comVtableFn(epVol, 14), epVol, uintptr(prevMuted), 0)
			}
			comRelease(epVol)
		}
	}()

	var audioClient uintptr
	hr, _, _ = syscall.SyscallN(
		comVtableFn(devObj, 3), // IMMDevice::Activate
		devObj,
		uintptr(unsafe.Pointer(&iidIAudioClient)),
		clsctxAll,
		0,
		uintptr(unsafe.Pointer(&audioClient)),
	)
	if comFailed(hr) || audioClient == 0 {
		return fmt.Errorf("Activate(IAudioClient) failed: 0x%08x", uint32(hr))
	}
	defer comRelease(audioClient)

	var mixFmtPtr uintptr
	hr, _, _ = syscall.SyscallN(comVtableFn(audioClient, 8), audioClient, uintptr(unsafe.Pointer(&mixFmtPtr))) // GetMixFormat
	if comFailed(hr) || mixFmtPtr == 0 {
		return fmt.Errorf("GetMixFormat failed: 0x%08x", uint32(hr))
	}
	defer procCoTaskMemFreeAudio.Call(mixFmtPtr)

	mixFmt := (*waveFormatEx)(unsafe.Pointer(mixFmtPtr))
	srcRate := int(mixFmt.SamplesPerSec)
	srcCh := int(mixFmt.Channels)
	bitsPerSample := int(mixFmt.BitsPerSample)
	isFloat := mixFmt.FormatTag == waveFormatIEEEFloat
	if mixFmt.FormatTag == waveFormatExtensible {
		ext := (*waveFormatExtensibleStruct)(unsafe.Pointer(mixFmtPtr))
		isFloat = ext.SubFormat == ksDataFormatSubtypeIEEEFloat
	}

	// 100ms shared buffer duration in 100ns units (1_000_000 = 100ms)
	const bufDurationHNS = int64(1_000_000)
	hr, _, _ = syscall.SyscallN(
		comVtableFn(audioClient, 3), // Initialize
		audioClient,
		wasapiShareModeShared,
		wasapiStreamFlagsLoopback,
		uintptr(bufDurationHNS),
		0,
		mixFmtPtr,
		0,
	)
	if comFailed(hr) {
		return fmt.Errorf("IAudioClient::Initialize(LOOPBACK) failed: 0x%08x", uint32(hr))
	}

	var capClient uintptr
	hr, _, _ = syscall.SyscallN(
		comVtableFn(audioClient, 14), // GetService
		audioClient,
		uintptr(unsafe.Pointer(&iidIAudioCaptureClient)),
		uintptr(unsafe.Pointer(&capClient)),
	)
	if comFailed(hr) || capClient == 0 {
		return fmt.Errorf("GetService(IAudioCaptureClient) failed: 0x%08x", uint32(hr))
	}
	defer comRelease(capClient)

	// Initialize native Media Foundation AAC-LC encoder when requested
	var aacEnc *mfAACEncoder
	if opts.PreferAAC {
		if enc, encErr := newMFAACEncoder(); encErr == nil {
			aacEnc = enc
			defer aacEnc.Close()
		} else {
			log.Printf("[audio:wasapi] MF AAC encoder unavailable (%v), falling back to IMA-ADPCM", encErr)
		}
	}

	hr, _, _ = syscall.SyscallN(comVtableFn(audioClient, 10), audioClient) // Start
	if comFailed(hr) {
		return fmt.Errorf("IAudioClient::Start failed: 0x%08x", uint32(hr))
	}
	defer syscall.SyscallN(comVtableFn(audioClient, 11), audioClient) // Stop

	resampler := NewPCMResampler(srcRate, srcCh)
	silence := NewSilenceTracker()
	var adpcmEnc IMAADPCMEncoder

	emitPCMFrame := func(pcm16 []byte) error {
		if !silence.ShouldEmit(pcm16) {
			return nil
		}
		if aacEnc != nil {
			frames, encErr := aacEnc.Encode(pcm16)
			if encErr != nil {
				return encErr
			}
			for _, rawAAC := range frames {
				if len(rawAAC) == 0 {
					continue
				}
				if err := onFrame(protocol.AudioCodecAAC, Channels, SampleRate, rawAAC); err != nil {
					return err
				}
			}
			return nil
		}
		blk := adpcmEnc.EncodeStereoBlock(pcm16)
		return onFrame(protocol.AudioCodecADPCM, Channels, SampleRate, blk)
	}

	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}

		for {
			var packetFrames uint32
			hr, _, _ = syscall.SyscallN(
				comVtableFn(capClient, 5), // GetNextPacketSize
				capClient,
				uintptr(unsafe.Pointer(&packetFrames)),
			)
			if uint32(hr) == wasapiErrDeviceInvalidated {
				return fmt.Errorf("audio endpoint invalidated")
			}
			if comFailed(hr) || packetFrames == 0 {
				break
			}

			var dataPtr uintptr
			var numFrames uint32
			var flags uint32
			hr, _, _ = syscall.SyscallN(
				comVtableFn(capClient, 3), // GetBuffer
				capClient,
				uintptr(unsafe.Pointer(&dataPtr)),
				uintptr(unsafe.Pointer(&numFrames)),
				uintptr(unsafe.Pointer(&flags)),
				0,
				0,
			)
			if uint32(hr) == wasapiErrDeviceInvalidated {
				return fmt.Errorf("audio endpoint invalidated")
			}
			if comFailed(hr) {
				break
			}

			var procErr error
			if numFrames > 0 {
				if (flags&wasapiBufferFlagSilent) != 0 || dataPtr == 0 {
					procErr = resampler.PushSilentFrames(int(numFrames), emitPCMFrame)
				} else if isFloat && bitsPerSample == 32 {
					totalFloats := int(numFrames) * srcCh
					samples := unsafe.Slice((*float32)(unsafe.Pointer(dataPtr)), totalFloats)
					procErr = resampler.PushFloat32(samples, emitPCMFrame)
				} else if bitsPerSample == 16 {
					totalBytes := int(numFrames) * srcCh * 2
					raw := unsafe.Slice((*byte)(unsafe.Pointer(dataPtr)), totalBytes)
					procErr = resampler.PushInt16(raw, emitPCMFrame)
				}
			}

			_, _, _ = syscall.SyscallN(comVtableFn(capClient, 4), capClient, uintptr(numFrames)) // ReleaseBuffer
			if procErr != nil {
				return procErr
			}
		}
	}
}
