#pragma once
#include "file_io.hpp"
#include "json.hpp"
#include <array>

namespace render {
inline constexpr char DefaultVenue[] = "shenzhen_bay_sports_center_gymnasium";
inline constexpr char BasicStudio[] = "basic_studio";
inline constexpr char NoVenue[] = "none";

inline constexpr std::string_view canonicalVenue(std::string_view id) {
    if (id == "default_studio" || id == "stadium") return DefaultVenue;
    if (id == "classic_studio") return BasicStudio;
    return id;
}

inline std::string_view effectiveVenue(std::string_view arenaId, std::string_view venueId) {
    return arenaId == "lab_flat" ? std::string_view(NoVenue) : canonicalVenue(venueId);
}

struct VenueFiles {
    std::filesystem::path geometry, environment;
};

// Uploaded views contain only the selected files. Never open or preload other venues.
inline VenueFiles venueFiles(const std::filesystem::path &root, std::string_view id) {
    if (!validAssetId(id)) throw std::invalid_argument("Invalid venue ID");
    const bool open = id == NoVenue;
    const auto folder = root / "environments" / (open ? DefaultVenue : std::string(id));
    VenueFiles files{open ? std::filesystem::path{} : folder / "stadium.glb", folder / "env.hdr"};
    const auto manifest = root / "manifest.json";
    if (!std::filesystem::is_regular_file(manifest)) return files;
    const auto bytes = readBinary(manifest);
    const auto data = json::parse(std::string(bytes.begin(), bytes.end()));
    const auto *venues = data.find("venues");
    if (!venues) return files;
    for (const auto &venue : venues->asArray()) {
        const auto *key = venue.find("id");
        if (!key || key->asString() != id) continue;
        if (auto *path = venue.find("assetPath"); !open && path) files.geometry = assetUri(folder, root, path->asString());
        if (auto *path = venue.find("envPath")) files.environment = assetUri(folder, root, path->asString());
        return files;
    }
    throw std::invalid_argument("Unknown venue: " + std::string(id));
}

// Eight sections in the glTF XZ plane, beginning at +X and proceeding towards +Z.
inline constexpr unsigned OverheadLayer = 1u << 8;
inline constexpr unsigned EnclosureLayer = 1u << 9;
inline constexpr unsigned StudioLayer = 1u << 10;
inline constexpr unsigned EastBooth = 1u << 11, WestBooth = 1u << 12;
inline constexpr unsigned Entrance = 1u << 13, CameraBridge = 1u << 14;
inline constexpr unsigned EastRadar = 1u << 15, WestRadar = 1u << 16;
inline constexpr unsigned venueMaterialLayers(unsigned layers, std::string_view name) {
    const bool shell = name == "Venue interior black" || name == "Venue roof structure";
    if ((layers & StudioLayer) && shell) layers |= EnclosureLayer;
    return layers;
}
inline constexpr unsigned venueLayer(std::string_view node) {
    if (node == "Studio") return StudioLayer;
    if (node.find("Venue_Overhead_") == 0) return OverheadLayer;
    if (node == "Venue_Sideline_0") return EastBooth;
    if (node == "Venue_Sideline_4") return WestBooth;
    if (node == "Venue_Sideline_2") return Entrance;
    if (node == "Venue_Sideline_6") return CameraBridge;
    if (node == "Venue_Radar_0") return EastRadar;
    if (node == "Venue_Radar_4") return WestRadar;
    constexpr std::string_view bowl = "Venue_Bowl_";
    if (node.size() == bowl.size() + 1 && node.find(bowl) == 0 && node.back() >= '0' && node.back() <= '7')
        return 1u << (node.back() - '0');
    return 0;
}

inline constexpr unsigned hiddenVenueLayers(float x, float y, float z, float forwardX, unsigned cameraMode = 0) {
    if (cameraMode == 5) return 0;
    const std::array<float, 8> distance{x, x+z, z, z-x, -x, -x-z, -z, x-z};
    const std::array<float, 4> rim{24.5f, 34.5f, 16.5f, 34.5f};
    unsigned mask = y >= 7.5f ? OverheadLayer : 0;
    // The unsegmented studio blocks an oblique sightline from behind the last row.
    const float depth = z < 0.f ? -z : z;
    if (depth >= 10.15f && y + .25f < .52f * (depth - 7.8f)) mask |= StudioLayer;
    if (x > 25.f || x < -25.f || z > 22.f || z < -22.f || y > 25.f) mask |= EnclosureLayer;
    // Sightlines from the playing field edge to the elevated booth bridges and gate lintels.
    if (x >= 16.3f && y < 1.5f * (x - 14.f)) mask |= EastBooth;
    if (-x >= 16.3f && y < 1.5f * (-x - 14.f)) mask |= WestBooth;
    if (z >= 11.1f && y < .88f * (z - 7.5f)) mask |= Entrance;
    if (-z >= 9.2f && y < 1.64f * (-z - 7.5f)) mask |= CameraBridge;
    // Only a nearby side-on inspection can keep the radar platform in front of the field.
    const bool inspection = y < 7.5f && depth <= 7.5f && x >= -20.f && x <= 20.f;
    if (x >= 14.41f && y < 8.6f * (x - 14.f) && (!inspection || forwardX < -.35f)) mask |= EastRadar;
    if (-x >= 14.41f && y < 8.6f * (-x - 14.f) && (!inspection || forwardX > .35f)) mask |= WestRadar;
    for (unsigned i = 0; i < distance.size(); ++i)
        if (distance[i] >= rim[i % 4]) mask |= 1u << i;
    return mask;
}

inline bool hiddenVenueMaterial(std::string_view name) {
    return name == "Venue lamp housings" || name == "Broadcast ceiling panels";
}

// Match the Three.js hall exposure in linear space. Other emission factors
// and authored screen textures are already calibrated in the venue asset.
inline float venueAlbedoScale(std::string_view name, float &emissiveStrength) {
    if (name == "Venue balcony edge") {
        emissiveStrength = .72f;
        return .10f;
    }
    if (name == "Stadium aisle trim") {
        emissiveStrength = .16f;
        return .04f;
    }
    if (name == "Grandstand tiers" || name == "Stadium seats") return .0085f;
    if (name == "Venue glass" || name == "Venue steel" || name == "Venue booth" || name == "Venue banner")
        return .14f;
    return .025f;
}
} // namespace render
